//! Inline supervisor permission request card rendered at the exact `toolCall` slot in a turn.
//!
//! Essential-mode boundary: when `OperatorView::Configuration` is hidden, waiting requests offer
//! **ONLY** `"Allow once"` and `"Deny"`. In full mode (`web_pages == "all"`), grantable requests
//! also offer `"Allow always"` / `"Allow always in {scope}"`.

use rune::{Color, Cursor, El, ScrollSpec, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, ScrollBar};
use usine_rune_core::api::types::{OperatorView, PermissionRequestView, RequestStateView};
use usine_rune_core::commands::{AppCommand, PermissionAnswer};
use usine_rune_core::conversations::requests::request_presentation;
use usine_rune_core::conversations::{
    ArgumentRow, RequestTone, allowance_label, denied_label, is_valid_json_text, outcome_label,
    request_tone,
};

use crate::state::{AppState, DisclosureState};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{open_external_url, usine_mark_running_el};
use crate::ui::conversations::{scope_display_name, scope_mark_el};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::transcript::tool::{DisclosureScope, code_panel_el};

/// Renders one supervisor permission request inline inside a turn's activity stream.
pub fn permission_request_card(
    req: &PermissionRequestView,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let parsed_state = req.parsed_state();
    let tone = request_tone(&parsed_state);
    let safe_id = sanitize_key_segment(&req.id);
    let scope_name = scope_display_name(state, req.project.as_deref());
    let scope_subject = if req.project.is_none() {
        "the instance".to_owned()
    } else {
        scope_name.clone()
    };

    let is_unknown = matches!(parsed_state, RequestStateView::Unknown(_));
    let border_color = if is_unknown {
        theme.colors.border_subtle
    } else {
        match tone {
            RequestTone::Waiting => tone_border(theme.colors.needs_you),
            RequestTone::Running => tone_border(theme.colors.run_active),
            RequestTone::Ran => tone_border(theme.colors.run_succeeded),
            RequestTone::Failed | RequestTone::Interrupted => tone_border(theme.colors.run_failed),
            RequestTone::Denied => theme.colors.border_subtle,
        }
    };

    let lead_icon = if is_unknown {
        icon(&icons::INFO, 15.0)
            .color(theme.colors.subtext0)
            .a11y_hidden()
    } else {
        match tone {
            RequestTone::Waiting => icon(&icons::SHIELD, 15.0)
                .color(theme.colors.needs_you)
                .a11y_hidden(),
            RequestTone::Running => usine_mark_running_el(14.0, theme),
            RequestTone::Ran => icon(&icons::GREEN_CHECK, 15.0)
                .color(theme.colors.run_succeeded)
                .a11y_hidden(),
            RequestTone::Failed => icon(&icons::CLOSE, 15.0)
                .color(theme.colors.run_failed)
                .a11y_hidden(),
            RequestTone::Denied => icon(&icons::BLOCKED, 15.0)
                .color(theme.colors.subtext0)
                .a11y_hidden(),
            RequestTone::Interrupted => icon(&icons::ALERT, 15.0)
                .color(theme.colors.needs_you)
                .a11y_hidden(),
        }
    };

    let header = row()
        .w_full()
        .gap(8.0)
        .items_start()
        .child(row().pt(2.0).shrink_by(0.0).child(lead_icon))
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(4.0)
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .center_y()
                        .flex_wrap()
                        .child(
                            text(req.summary.clone())
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.text)
                                .wrap(),
                        )
                        .children((!req.target.trim().is_empty()).then(|| {
                            text(req.target.clone())
                                .font(theme.mono_sm())
                                .color(theme.colors.subtext0)
                        })),
                )
                .child(
                    row()
                        .gap(4.0)
                        .center_y()
                        .child(scope_mark_el(state, req.project.as_deref(), 14.0, theme))
                        .child(
                            text(scope_name.clone())
                                .font(theme.kit.ty.small)
                                .color(theme.colors.subtext0),
                        ),
                ),
        );

    let presentation = request_presentation(req, &parsed_state);
    let args_section = if presentation.expanded {
        argument_grid(&presentation.rows, theme)
    } else {
        arguments_section(&presentation.rows, &safe_id, state, theme)
    };
    let mut footer_section = request_footer(
        req,
        &parsed_state,
        &safe_id,
        &scope_name,
        &scope_subject,
        state,
        theme,
    );
    if let Some(issue) = presentation.issue {
        footer_section = footer_section.child(
            Button::new(format!("{}#{}", issue.repository, issue.number))
                .icon(&icons::ARROW_UP_RIGHT)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .help(issue.url.clone())
                .on_press_tx(move |s: &mut AppState, tx| open_external_url(s, &issue.url, tx))
                .build(&theme.kit)
                .key(format!("perm-issue-{safe_id}")),
        );
    }

    col()
        .key(format!("perm-req-{safe_id}"))
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, border_color)
        .child(header)
        .child(col().w_full().pl(24.0).child(args_section))
        .child(col().w_full().pl(24.0).gap(8.0).child(footer_section))
}

fn arguments_section(
    rows: &[ArgumentRow],
    safe_id: &str,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    if rows.is_empty() {
        return text("No arguments")
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0);
    }

    let dkey = format!("perm-args:{safe_id}");
    let open = DisclosureScope::Conversation.get(state, &dkey) != DisclosureState::Closed;
    let toggle_key = dkey.clone();

    let trigger = row()
        .key(format!("perm-args-toggle-{safe_id}"))
        .px(6.0)
        .py(2.0)
        .gap(4.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.surface0.alpha(0.65))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            DisclosureScope::Conversation.toggle_open(s, &toggle_key);
        })
        .child(
            icon(
                if open {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                11.0,
            )
            .color(theme.colors.subtext0),
        )
        .child(
            text(format!("Arguments · {}", rows.len()))
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext0),
        );

    let mut block = col().w_full().gap(6.0).child(trigger);
    if open {
        block = block.child(
            col()
                .key(format!("perm-args-body-{safe_id}"))
                .w_full()
                .max_h(220.0)
                .pl(8.0)
                .border_sides([0.0, 0.0, 0.0, 1.0], theme.colors.border_subtle)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(argument_grid(rows, theme))
                .scroll_bar_styled(theme.scroll_bar()),
        );
    }
    block
}

fn argument_grid(rows: &[ArgumentRow], theme: &UsineTheme) -> El {
    let mut grid = col().w_full().gap(4.0);
    for arg in rows {
        grid = grid.child(
            row()
                .w_full()
                .gap(12.0)
                .items_start()
                .child(
                    text(arg.key.clone())
                        .w(116.0)
                        .shrink_by(0.0)
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext0)
                        .wrap(),
                )
                .child(
                    text(arg.value.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .selectable(true)
                        .wrap()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                ),
        );
    }
    grid
}

fn request_footer(
    req: &PermissionRequestView,
    parsed_state: &RequestStateView,
    safe_id: &str,
    scope_name: &str,
    scope_subject: &str,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let mut col_el = col().w_full().gap(8.0);
    let in_flight = state.conversation_ui.answering_requests.contains(&req.id);

    match parsed_state {
        RequestStateView::Waiting => {
            let mut status_line = row().w_full().gap(4.0).center_y().flex_wrap().child(
                text("Waiting for an answer")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.needs_you),
            );
            if !req.answerable {
                status_line = status_line.child(
                    text(format!(
                        "· Answering needs {} access on {scope_subject}",
                        req.permission
                    ))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
                    .wrap(),
                );
            }
            col_el = col_el.child(status_line);

            // Essential mode exposes ONLY "Allow once" and "Deny" — standing grants require
            // Configuration view visibility (`web_pages == "all"`) and `req.grantable`.
            if req.answerable {
                let cid_once = req.conversation.clone();
                let rid_once = req.id.clone();
                let cid_deny = req.conversation.clone();
                let rid_deny = req.id.clone();

                let mut allow_btn = Button::new("Allow once")
                    .icon(&icons::CHECK)
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Regular)
                    .disabled(in_flight);
                if !in_flight {
                    allow_btn = allow_btn.on_press(move |s: &mut AppState| {
                        s.conversation_ui.request_errors.remove(&rid_once);
                        s.conversation_ui
                            .answering_requests
                            .insert(rid_once.clone());
                        s.send(AppCommand::AnswerPermissionRequest {
                            conversation_id: cid_once.clone(),
                            request_id: rid_once.clone(),
                            answer: PermissionAnswer::Once,
                        });
                    });
                }

                let allow_always_el =
                    (req.grantable && state.shows_view(OperatorView::Configuration)).then(|| {
                        let cid_always = req.conversation.clone();
                        let rid_always = req.id.clone();
                        let always_label = if req.project.is_some() {
                            format!("Allow always in {scope_name}")
                        } else {
                            "Allow always".to_owned()
                        };
                        let mut always_btn = Button::new(always_label)
                            .icon(&icons::SHIELD)
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Regular)
                            .disabled(in_flight);
                        if !in_flight {
                            always_btn = always_btn.on_press(move |s: &mut AppState| {
                                s.conversation_ui.request_errors.remove(&rid_always);
                                s.conversation_ui
                                    .answering_requests
                                    .insert(rid_always.clone());
                                s.send(AppCommand::AnswerPermissionRequest {
                                    conversation_id: cid_always.clone(),
                                    request_id: rid_always.clone(),
                                    answer: PermissionAnswer::Always,
                                });
                            });
                        }
                        always_btn
                            .build(&theme.kit)
                            .key(format!("perm-allow-always-{safe_id}"))
                    });

                let mut deny_btn = Button::new("Deny")
                    .icon(&icons::CLOSE)
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Regular)
                    .disabled(in_flight);
                if !in_flight {
                    deny_btn = deny_btn.on_press(move |s: &mut AppState| {
                        s.conversation_ui.request_errors.remove(&rid_deny);
                        s.conversation_ui
                            .answering_requests
                            .insert(rid_deny.clone());
                        s.send(AppCommand::AnswerPermissionRequest {
                            conversation_id: cid_deny.clone(),
                            request_id: rid_deny.clone(),
                            answer: PermissionAnswer::Deny,
                        });
                    });
                }

                col_el = col_el.child(
                    row()
                        .key(format!("perm-actions-{safe_id}"))
                        .gap(8.0)
                        .center_y()
                        .flex_wrap()
                        .child(
                            allow_btn
                                .build(&theme.kit)
                                .key(format!("perm-allow-once-{safe_id}")),
                        )
                        .children(allow_always_el)
                        .child(
                            deny_btn
                                .build(&theme.kit)
                                .key(format!("perm-deny-{safe_id}")),
                        ),
                );
            }
        }
        RequestStateView::Unknown(tag) => {
            let label = if tag.trim().is_empty() {
                "Status: unknown".to_owned()
            } else {
                format!("Status: {tag}")
            };
            col_el = col_el.child(
                text(label)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
        }
        RequestStateView::Denied { by, .. } => {
            col_el = col_el.child(
                text(denied_label(by))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
        }
        RequestStateView::Allowed { allowance }
        | RequestStateView::Ran { allowance, .. }
        | RequestStateView::Failed { allowance, .. }
        | RequestStateView::Interrupted { allowance, .. } => {
            let project_for_label = req.project.as_deref().map(|_| scope_name);
            let allow_txt = allowance_label(allowance, project_for_label);
            let outcome_txt = outcome_label(parsed_state).unwrap_or("");
            let outcome_color: Color = match parsed_state {
                RequestStateView::Ran { .. } => theme.colors.text,
                RequestStateView::Failed { .. } | RequestStateView::Interrupted { .. } => {
                    theme.colors.run_failed
                }
                RequestStateView::Allowed { .. } => theme.colors.run_active,
                _ => theme.colors.subtext0,
            };

            let mut summary_row = row().w_full().gap(4.0).center_y().flex_wrap().child(
                text(allow_txt)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
            if !outcome_txt.is_empty() {
                summary_row = summary_row
                    .child(
                        text("·")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.overlay0),
                    )
                    .child(
                        text(outcome_txt)
                            .font(theme.kit.ty.small_medium)
                            .color(outcome_color),
                    );
            }
            col_el = col_el.child(summary_row);

            if let RequestStateView::Failed { error, .. } = parsed_state
                && !error.trim().is_empty()
            {
                col_el = col_el.child(
                    col()
                        .key(format!("perm-failed-box-{safe_id}"))
                        .w_full()
                        .max_h(140.0)
                        .padding(8.0)
                        .radius(theme.kit.radius.sm)
                        .fill(theme.colors.run_failed.alpha(0.09))
                        .border(1.0, tone_border(theme.colors.run_failed))
                        .scroll(ScrollSpec {
                            stick_bottom: false,
                        })
                        .child(
                            text(error.clone())
                                .font(theme.kit.ty.small)
                                .color(theme.colors.run_failed)
                                .selectable(true)
                                .wrap()
                                .w_full(),
                        )
                        .scroll_bar_styled(theme.scroll_bar()),
                );
            }

            if let RequestStateView::Ran { result, .. } = parsed_state
                && !result.trim().is_empty()
            {
                col_el = col_el.child(result_disclosure(result, safe_id, state, theme));
            }
        }
    }

    if let Some(err) = state.conversation_ui.request_errors.get(&req.id) {
        col_el = col_el.child(
            Callout::danger()
                .role("alert")
                .title("Could not submit answer")
                .description(err.clone())
                .build(&theme.kit)
                .key(format!("perm-error-{safe_id}")),
        );
    }

    col_el
}

fn result_disclosure(result: &str, safe_id: &str, state: &AppState, theme: &UsineTheme) -> El {
    let dkey = format!("perm-result:{safe_id}");
    let open = DisclosureScope::Conversation.get(state, &dkey) != DisclosureState::Closed;
    let toggle_key = dkey.clone();

    let trigger = row()
        .key(format!("perm-result-toggle-{safe_id}"))
        .px(6.0)
        .py(2.0)
        .gap(4.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.surface0.alpha(0.65))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            DisclosureScope::Conversation.toggle_open(s, &toggle_key);
        })
        .child(
            icon(
                if open {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                11.0,
            )
            .color(theme.colors.subtext0),
        )
        .child(
            text("Result")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext0),
        );

    let mut block = col().w_full().gap(6.0).child(trigger);
    if open {
        let lang = if is_valid_json_text(result) {
            "json"
        } else {
            "text"
        };
        let formatted = if lang == "json" {
            serde_json::from_str::<serde_json::Value>(result)
                .ok()
                .and_then(|v| serde_json::to_string_pretty(&v).ok())
                .unwrap_or_else(|| result.to_owned())
        } else {
            result.to_owned()
        };
        block = block.child(code_panel_el(
            "Result",
            &formatted,
            lang,
            false,
            &format!("perm-res-{safe_id}"),
            DisclosureScope::Conversation,
            state,
        ));
    }
    block
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Cx, Env, Runtime};
    use serde_json::json;

    #[test]
    fn create_issue_permission_shows_the_draft_and_opens_the_created_issue() {
        fn view(s: &AppState, _: &mut Cx<AppState>) -> El {
            let mut request: PermissionRequestView = serde_json::from_value(json!({
                "id":"req", "conversation":"thread", "turn":"turn", "operation":"createIssue",
                "summary":"Create issue", "target":"acme/web", "permission":"operate",
                "requestedAt":"2026-12-01T10:00:00Z",
                "arguments":{"project":"main","body":{
                    "repository":"acme/web","title":"Focus","body":"Tab\nShift+Tab"
                }},
                "state":{"_tag":"Ran","result":json!({
                    "repository":"acme/web","number":42,"url":"https://github.com/acme/web/issues/42"
                }).to_string()}
            })).unwrap_or_else(|err| panic!("permission: {err}"));
            let completed = permission_request_card(&request, s, &s.theme);
            request.id = "pending".into();
            request.state = json!({"_tag":"Waiting"});
            request.arguments["body"]["toLane"] = json!("ready");
            request.arguments["body"]["body"] = json!("First line\nSecond line");
            col()
                .w_full()
                .child(permission_request_card(&request, s, &s.theme))
                .child(completed)
        }
        let state = AppState::new("/tmp/usine-issue".into(), None);
        let mut rt = Runtime::new(state, view, (760.0, 900.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        let elements = rt.elements();
        let card_text = |key: &str| {
            elements
                .iter()
                .filter(|el| el.path.split('/').any(|part| part == key))
                .filter_map(|el| el.text.as_deref())
                .collect::<Vec<_>>()
        };
        let pending = card_text("perm-req-pending");
        assert!(pending.contains(&"First line\nSecond line"));
        assert!(pending.contains(&"ready"));
        assert!(!pending.contains(&"No lane (no labels)"));

        let completed = card_text("perm-req-req");
        assert!(completed.contains(&"Tab\nShift+Tab"));
        assert!(completed.contains(&"No lane (no labels)"));
        assert!(completed.contains(&"acme/web#42"));
        rt.click("perm-issue-req");
        assert_eq!(
            rt.take_url_requests(),
            ["https://github.com/acme/web/issues/42"]
        );
    }
}
