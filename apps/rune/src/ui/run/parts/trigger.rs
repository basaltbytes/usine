//! `EventDocument` (Trigger tab: item snapshot, `RunAgainLine`, `ApprovalLine`, and Raw details).

use crate::commands::{OpensPage, ids};
use crate::ui::components::read::DetailPrefetch;
use rune::{Cursor, El, Span, Tx, col, icon, row, text};
use rune_kit::Markdown;
use usine_rune_core::api::types::{
    ApprovalDecision, ApprovalLabel, ApprovalView, RunDetailView, RunView,
};

use crate::state::{AppState, day_time_label, full_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{item_mark_el, open_external_url, standard_card};

use super::{RunTarget, decode_event_item, markdown_with_code_frames, short_prefix};

/// Renders the Trigger tab document: decoded GitHub item snapshot (or schedule fallback),
/// `RunAgainLine`, `ApprovalLine`, and collapsible `"Raw details"`.
pub fn event_document_el(detail: &RunDetailView, raw_open: bool, theme: &UsineTheme) -> El {
    event_document_inner(detail, raw_open, RunTarget::Drawer, theme)
}

/// Renders the Trigger document bound to `target` so toggling `"Raw details"` updates
/// `active_run.raw_trigger_open` on [`RunTarget::Page`] and `run_drawer.raw_trigger_open` on
/// [`RunTarget::Drawer`].
pub fn event_document_for_target(
    detail: &RunDetailView,
    target: RunTarget,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    event_document_inner(detail, target.raw_trigger_open(state), target, theme)
}

fn event_document_inner(
    detail: &RunDetailView,
    raw_open: bool,
    target: RunTarget,
    theme: &UsineTheme,
) -> El {
    let run = &detail.run;
    let mut doc = col().key("run-trigger-doc").w_full().gap(12.0);

    if let Some(snapshot) = decode_event_item(&detail.event_payload) {
        let mut info = col().w_full().gap(12.0).child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .flex_wrap()
                .child(
                    text(format!("{} matched", run.loop_name))
                        .font(theme.kit.ty.ui)
                        .color(theme.colors.text),
                )
                .child(item_mark_el(
                    snapshot.wire_kind,
                    snapshot.wire_state,
                    snapshot.number,
                    Some(&snapshot.url),
                    theme,
                ))
                .child(
                    text(snapshot.title.clone())
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.text)
                        .wrap()
                        .shrink(),
                ),
        );

        let mut facts =
            col()
                .w_full()
                .gap(4.0)
                .child(fact_kv_row("State", snapshot.state_label, theme));
        let decided = run
            .approval_decision
            .as_ref()
            .map_or(&[][..], |d| &d.labels[..]);
        facts = facts.children(labels_row_el(&snapshot.labels, decided, theme));
        if let Some(author) = snapshot.author {
            facts = facts.child(fact_kv_row("Author", author, theme));
        }
        info = info.child(facts);

        if let Some(line) = run_again_line_el(run, theme) {
            info = info.child(line);
        }
        info = info.children(approval_rows_el(run.approval_decision.as_ref(), theme));
        if let Some(line) = approval_line_el(run.approval.as_ref(), theme) {
            info = info.child(line);
        }
        if let Some(body) = snapshot.body {
            let md = Markdown::new(&body)
                .style(crate::ui::markdown::markdown_style(theme, false))
                .scroll_wide(true)
                .selectable(true)
                .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| open_external_url(s, url, tx))
                .build(&theme.kit)
                .key("run-trigger-body-md");
            info = info.child(
                col()
                    .w_full()
                    .pt(8.0)
                    .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                    .child(md),
            );
        }
        doc = doc.child(info);
    } else {
        let mut fallback = col().w_full().gap(8.0).child(
            text(format!("Opened by {} on {}", run.loop_name, run.repository))
                .font(theme.kit.ty.ui)
                .color(theme.colors.text)
                .wrap(),
        );
        if let Some(line) = run_again_line_el(run, theme) {
            fallback = fallback.child(line);
        }
        fallback = fallback.children(approval_rows_el(run.approval_decision.as_ref(), theme));
        if let Some(decision) = &run.approval_decision {
            fallback = fallback.children(labels_row_el(&[], &decision.labels, theme));
        }
        if let Some(line) = approval_line_el(run.approval.as_ref(), theme) {
            fallback = fallback.child(line);
        }
        doc = doc.child(fallback);
    }

    // Collapsible Raw details section
    let raw_toggle = row()
        .key("run-trigger-raw-toggle")
        .px(6.0)
        .py(4.0)
        .gap(6.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            target.toggle_raw_trigger_open(s);
        })
        .child(
            icon(
                if raw_open {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                13.0,
            )
            .color(theme.colors.text_muted),
        )
        .child(
            text("Raw details")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_muted),
        );

    let mut raw_section = col().w_full().gap(8.0).child(raw_toggle);
    if raw_open {
        let pretty = serde_json::to_string_pretty(&detail.event_payload)
            .unwrap_or_else(|_| "null".to_owned());
        raw_section = raw_section
            .child(
                text(detail.event_dedup_key.clone())
                    .font(theme.mono_sm())
                    .color(theme.colors.text_muted)
                    .wrap()
                    .w_full(),
            )
            .child(
                standard_card(theme)
                    .key("run-trigger-raw-card")
                    .child(
                        text("Event payload")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text_muted),
                    )
                    .child(markdown_with_code_frames(
                        &format!("```json\n{pretty}\n```"),
                        "run-trigger-raw-payload",
                        false,
                        theme,
                    )),
            );
    }

    doc.child(raw_section)
}

fn fact_kv_row(label: &str, value: String, theme: &UsineTheme) -> El {
    fact_kv_row_el(label, fact_value(value, theme), theme)
}

fn fact_value(value: String, theme: &UsineTheme) -> El {
    text(value)
        .font(theme.kit.ty.small)
        .color(theme.colors.text)
        .wrap()
}

fn fact_kv_row_el(label: &str, value: El, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .gap(12.0)
        .items_start()
        .child(
            text(label.to_owned())
                .w(76.0)
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        )
        .child(value.grow(1.0).shrink().min_w(0.0))
}

/// Says whether the run needed an approval, and what decided it.
fn approval_rows_el(decision: Option<&ApprovalDecision>, theme: &UsineTheme) -> Option<El> {
    let decision = decision?;
    let required = if decision.required {
        "Required"
    } else {
        "Not required"
    };
    let mut rows = col()
        .key("run-approval-decision")
        .w_full()
        .gap(4.0)
        .child(fact_kv_row("Approval", required.to_owned(), theme));
    if let Some(condition) = &decision.condition {
        let written = text(condition.clone())
            .font(theme.kit.ty.mono.features("'liga' 0, 'calt' 0"))
            .color(theme.colors.text)
            .wrap();
        rows = rows.child(fact_kv_row_el("Condition", written, theme));
    }
    if let Some(error) = &decision.error {
        rows = rows.child(fact_kv_row("Error", error.clone(), theme));
    }
    Some(rows)
}

/// Lists the `labels` of the item. Those that the approval read, `decided`, have the account that set
/// them.
fn labels_row_el(labels: &[String], decided: &[ApprovalLabel], theme: &UsineTheme) -> Option<El> {
    if decided.is_empty() {
        return (!labels.is_empty()).then(|| fact_kv_row("Labels", labels.join(", "), theme));
    }
    let set = decided.iter().map(|set| {
        let actor = set.actor.as_deref().unwrap_or("Unknown");
        let line = format!("{} {actor}", set.label);
        let by = Span::new(set.label.len(), line.len()).color(theme.colors.text_muted);
        fact_value(line, theme).spans([by])
    });
    let unread = labels
        .iter()
        .filter(|label| !decided.iter().any(|set| set.label == **label))
        .map(|label| fact_value(label.clone(), theme));
    let lines = col().gap(2.0).children(set).children(unread);
    Some(fact_kv_row_el("Labels", lines, theme))
}

/// Renders `"Run again [by login] · <time> · from run <short-id>"` with a clickable source run link.
pub fn run_again_line_el(run: &RunView, theme: &UsineTheme) -> Option<El> {
    let ra = run.run_again.as_ref()?;
    let actor = match ra.requested_by.as_deref().filter(|s| !s.is_empty()) {
        Some(login) => format!("Run again by {login}"),
        None => "Run again".to_owned(),
    };
    let short_id = short_prefix(&ra.from, 8);
    let source_run_id = ra.from.clone();

    Some(
        row()
            .key("run-again-line")
            .w_full()
            .gap(6.0)
            .center_y()
            .flex_wrap()
            .child(
                text(actor)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
            )
            .child(
                text("·")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_faint),
            )
            .child(
                text(day_time_label(&run.opened_at))
                    .font(theme.mono_sm())
                    .color(theme.colors.text_muted)
                    .help(full_time_label(&run.opened_at)),
            )
            .child(
                text("·")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_faint),
            )
            .child(
                text("from run")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
            )
            .child(
                row()
                    .key(format!("run-again-source-{}", ra.from))
                    .px(4.0)
                    .py(2.0)
                    .radius(theme.kit.radius.xs)
                    .hover(theme.colors.hover_subtle)
                    .cursor(Cursor::Pointer)
                    .prefetch_run(&source_run_id)
                    .opens_page(ids::RUN_OPEN.on(source_run_id.as_str()))
                    .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                        s.follow_link(ids::RUN_OPEN.on(source_run_id.as_str()), tx);
                    })
                    .child(
                        text(short_id)
                            .font(theme.mono_sm())
                            .color(theme.ink(theme.colors.accent)),
                    ),
            ),
    )
}

/// Renders `"Approved [by login] · <time> [· from the UI]"` when the run has an approval record.
pub fn approval_line_el(approval: Option<&ApprovalView>, theme: &UsineTheme) -> Option<El> {
    let ap = approval?;
    let approver = ap
        .source
        .as_ref()
        .and_then(|s| s.approver.as_deref())
        .filter(|s| !s.is_empty());
    let actor = match approver {
        Some(login) => format!("Approved by {login}"),
        None => "Approved".to_owned(),
    };
    let channel = ap.source.as_ref().and_then(|s| match s.channel.as_str() {
        "ui" => Some("from the UI".to_owned()),
        "" => None,
        other => Some(other.to_owned()),
    });

    let mut line = row()
        .key("run-approval-line")
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            text(actor)
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        )
        .child(
            text("·")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_faint),
        )
        .child(
            text(day_time_label(&ap.approved_at))
                .font(theme.mono_sm())
                .color(theme.colors.text_muted)
                .help(full_time_label(&ap.approved_at)),
        );

    if let Some(ch) = channel {
        line = line
            .child(
                text("·")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_faint),
            )
            .child(
                text(ch)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
            );
    }
    Some(line)
}
