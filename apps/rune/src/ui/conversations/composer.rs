//! New-conversation setup view, shared `PanelFooter` gating, and thread follow-up composer.

use crate::ui::components::Callout;
use chrono::Utc;
use rune::{Color, Cursor, El, Key, KeyEvent, ScrollSpec, Tx, col, icon, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Kit, ScrollBar, TextArea};
use usine_rune_core::api::types::{ConversationView, draft_text};
use usine_rune_core::commands::{AppCommand, ConversationCreateOrigin};
use usine_rune_core::conversations::PendingMessage;
use usine_rune_core::conversations::computers::Sentence;

use super::attachments::with_files;
use crate::state::{AppState, Composer};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::Pill;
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
    composer: &Composer,
    composer_child: El,
    in_panel: bool,
    theme: &UsineTheme,
) -> Option<El> {
    let status = state.conversation_status.as_ref();
    let refusing = status.filter(|_| !state.shows_composer(composer));
    let inner = if let Some(setup) = refusing.filter(|s| s.state == "setup-required") {
        setup_required_card(setup.reason.as_deref().unwrap_or(""), theme)
    } else if let Some(refused) = read_only_reason.or_else(|| refusing?.refusal.as_deref()) {
        text(refused.to_owned())
            .font(theme.kit.ty.ui)
            .color(theme.colors.text_muted)
            .wrap()
            .w_full()
    } else {
        status?;
        composer_child
    };

    let footer = col()
        .w_full()
        .shrink_by(0.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
    Some(if in_panel {
        footer
            .px(16.0)
            .py(12.0)
            .fill(theme.colors.panel)
            .child(inner)
    } else {
        footer
            .pt(10.0)
            .pb(14.0)
            .child(super::page_column(theme).child(inner))
    })
}

/// Says why the message can't go yet: its place can't run it until the member chooses another one,
/// the app still checks the agents here, or the instance doesn't know this computer yet.
pub(crate) fn place_notice(
    state: &AppState,
    composer: &Composer,
    theme: &UsineTheme,
) -> Option<El> {
    let words = match state.place_for(composer) {
        Some(place) if state.takes_messages(&place) => return None,
        Some(_) => Sentence::ChoosePlace.text(),
        None if state.awaits_agent_check() => Sentence::CheckingAgents.text(),
        None if state.awaits_first_connection() => {
            "You can send once this computer connects to the instance."
        }
        None => return None,
    };
    Some(
        text(words)
            .role("status")
            .key("conv-place-notice")
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted)
            .wrap()
            .w_full(),
    )
}

/// The page's composer sits on the canvas, so its field takes the panel fill to stand out.
fn composer_kit(in_panel: bool, theme: &UsineTheme) -> Kit {
    let mut kit = theme.kit.clone();
    if !in_panel {
        kit.c.bg_base = theme.colors.panel;
    }
    kit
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
            if matches!(tools, Some("read" | "read-only")) {
                "Host login, read-only tools. Changes require member approval.".to_owned()
            } else {
                "Host login & tools. Changes require member approval.".to_owned()
            }
        }
        _ => "Read-only access. Changes require member approval.".to_owned(),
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

    let header = if in_panel {
        let back = IconButton::new(&icons::ARROW_LEFT)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("Back to conversations")
            .help("Back to conversations")
            .on_press(|s: &mut AppState| {
                s.return_panel_to_inbox();
            })
            .build(&theme.kit)
            .key("panel-new-back");
        super::panel_header("New conversation", Some(back), None, header_controls, theme)
    } else {
        super::page_title("New conversation", None, theme)
    };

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
                    .color(theme.colors.text_muted),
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
        .fill(theme.colors.surface.alpha(0.32))
        .border(1.0, theme.colors.border_subtle)
        .child(
            row().pt(2.0).shrink_by(0.0).child(
                icon(&icons::INFO, 14.0)
                    .color(theme.colors.text_muted)
                    .a11y_hidden(),
            ),
        )
        .child(
            text(access_notice_text(state))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        );

    let body_inner = if in_panel {
        col().w_full().padding(16.0)
    } else {
        super::page_column(theme).pb(16.0)
    };
    let mut body_inner = body_inner.gap(16.0).children(scope_section).child(notice);

    if let Some(pending) = &state.conversation_ui.creating_pending {
        body_inner = body_inner.child(optimistic_unsent_bubble(pending, theme));
    }

    let (fixed_header, page_header) = if in_panel {
        (Some(header), None)
    } else {
        (None, Some(header))
    };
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
        .children(page_header)
        .child(body_inner)
        .scroll_bar_styled(theme.scroll_bar());

    let files = &state.conversation_ui.new_files;
    let draft_empty = !files.can_send(&state.new_conversation_input.text);
    let send_disabled = creating || draft_empty || !state.can_send_from(&Composer::New);

    let send_btn = round_action_button(
        if in_panel {
            "panel-new-conv-send"
        } else {
            "conv-new-send"
        },
        &icons::ARROW_UP,
        if creating { "Sending…" } else { "Send" },
        RoundActionTone::Primary,
        send_disabled,
        theme,
        move |s: &mut AppState, _: &mut Tx| submit_new_conversation(s, in_panel),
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
        .build(&composer_kit(in_panel, theme))
        .key(if in_panel {
            "panel-new-conv-input"
        } else {
            "conv-new-input"
        });

    let controls = super::runs_on::composer_row(state, &Composer::New, in_panel, theme);
    let mut composer_col = col()
        .w_full()
        .gap(8.0)
        .children(super::runs_on::offer(state, theme));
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
        .children(place_notice(state, &Composer::New, theme))
        .child(with_files(
            textarea,
            Composer::New,
            files,
            creating,
            controls,
            theme,
        ))
        .child(crate::ui::transcript::composer::message_keys(theme));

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
        .children(fixed_header)
        .child(body_scroll);

    let reason = if state.server.member_login.is_none() {
        Some("Read only. Posting needs a member sign-in".to_owned())
    } else if !has_choices {
        Some("Read only. Posting needs operate access on a project".to_owned())
    } else {
        read_only_reason(state, selected_scope.as_deref())
    };
    if let Some(footer) = panel_footer_el(
        state,
        reason.as_deref(),
        &Composer::New,
        composer_col,
        in_panel,
        theme,
    ) {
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
    let mut pill = Pill::choice(label, active, theme)
        .lead(scope_mark_el(state, project.as_deref(), 14.0, theme))
        .build(theme)
        .key(key);

    if !disabled {
        let choice = project;
        pill = pill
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
    let composer = Composer::Reply(cid.clone());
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
        round_action_button(
            if in_panel {
                "panel-conv-stop-btn"
            } else {
                "conv-stop-btn"
            },
            &icons::STOP_SQUARE,
            if canceling { "Stopping…" } else { "Stop" },
            RoundActionTone::Stop,
            canceling,
            theme,
            move |s: &mut AppState, _: &mut Tx| {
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
        round_action_button(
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
            RoundActionTone::Primary,
            posting_in_flight || draft_empty || !state.can_send_from(&composer),
            theme,
            move |s: &mut AppState, _: &mut Tx| submit_thread_message(s, &cid_send),
        )
    };

    let placeholder = if running_turn_id.is_some() {
        "Ask a follow-up…"
    } else {
        "Ask about runs, tasks, or the source"
    };

    let cid_submit = cid.clone();
    let target = composer.clone();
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
        .build(&composer_kit(in_panel, theme))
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

    let controls = super::runs_on::composer_row(state, &composer, in_panel, theme);
    composer_col = composer_col
        .children(place_notice(state, &composer, theme))
        .child(with_files(
            textarea,
            composer.clone(),
            files,
            posting_in_flight,
            controls,
            theme,
        ))
        .child(
            row()
                .w_full()
                .gap(12.0)
                .center_y()
                .child(
                    crate::ui::transcript::composer::message_keys(theme)
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                )
                .children(usage.and_then(|usage| super::usage::context_ring(state, usage, theme))),
        );
    let reason = read_only_reason(state, conv.conversation.project_scope());
    panel_footer_el(
        state,
        reason.as_deref(),
        &composer,
        composer_col,
        in_panel,
        theme,
    )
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
    if !Composer::New.can_post(state)
        || state.conversation_ui.creating_pending.is_some()
        || !state.can_send_from(&Composer::New)
    {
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
        place: state.place_to_start(),
        origin,
    });
}

fn submit_thread_message(state: &mut AppState, conversation_id: &str) {
    let composer = Composer::Reply(conversation_id.to_owned());
    if !composer.can_post(state)
        || !state.can_send_from(&composer)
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
        review_request: None,
        conversation_id: conversation_id.to_owned(),
        body,
        uploads,
        place: state.place_to_reply(conversation_id),
    });
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum RoundActionTone {
    Primary,
    /// Ends what runs.
    Stop,
    Neutral,
}

/// The round button at the end of a message box.
pub(crate) fn round_action_button(
    key: &str,
    glyph: &'static rune::Icon,
    label: &'static str,
    tone: RoundActionTone,
    disabled: bool,
    theme: &UsineTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    let (bg, hover_bg, fg): (Color, Color, Color) = match tone {
        _ if disabled => (
            theme.colors.surface_hover.alpha(0.55),
            theme.colors.surface_hover.alpha(0.55),
            theme.colors.text_faint,
        ),
        RoundActionTone::Primary => (
            theme.colors.accent,
            theme.colors.accent.alpha(0.88),
            theme.colors.ink_on_accent,
        ),
        RoundActionTone::Stop => (
            theme.colors.run_failed.alpha(0.20),
            theme.colors.run_failed.alpha(0.32),
            theme.colors.run_failed,
        ),
        RoundActionTone::Neutral => (
            theme.colors.surface,
            theme.colors.surface_hover,
            theme.colors.text,
        ),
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

    if tone == RoundActionTone::Stop && !disabled {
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
                        .fill(theme.colors.surface.alpha(0.70))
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
                        .color(theme.detail_ink),
                ),
        )
}
