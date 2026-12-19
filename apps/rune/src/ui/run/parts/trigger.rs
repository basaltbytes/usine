//! `EventDocument` (Trigger tab: item snapshot, `RunAgainLine`, `ApprovalLine`, and Raw details).

use crate::ui::components::read::DetailPrefetch;
use rune::{Cursor, El, Tx, col, icon, row, text};
use rune_kit::Markdown;
use usine_rune_core::api::types::{ApprovalView, RunDetailView, RunView};

use crate::state::{AppState, day_time_label, full_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{item_mark_el, open_external_url};

use super::{RunTarget, decode_event_item, short_prefix};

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
        if !snapshot.labels.is_empty() {
            facts = facts.child(fact_kv_row("Labels", snapshot.labels.join(", "), theme));
        }
        if let Some(author) = snapshot.author {
            facts = facts.child(fact_kv_row("Author", author, theme));
        }
        info = info.child(facts);

        if let Some(line) = run_again_line_el(run, theme) {
            info = info.child(line);
        }
        if let Some(line) = approval_line_el(run.approval.as_ref(), theme) {
            info = info.child(line);
        }
        if let Some(body) = snapshot.body {
            let md = Markdown::new(&body)
                .style(crate::ui::markdown::catppuccin_markdown_style(theme, false))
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
        .hover(theme.colors.surface0.alpha(0.65))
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
            .color(theme.colors.subtext0),
        )
        .child(
            text("Raw details")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext0),
        );

    let mut raw_section = col().w_full().gap(8.0).child(raw_toggle);
    if raw_open {
        let pretty = serde_json::to_string_pretty(&detail.event_payload)
            .unwrap_or_else(|_| "null".to_owned());
        raw_section = raw_section
            .child(
                text(detail.event_dedup_key.clone())
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext0)
                    .wrap()
                    .w_full(),
            )
            .child(
                col()
                    .key("run-trigger-raw-payload")
                    .w_full()
                    .radius(theme.kit.radius.md)
                    .fill(theme.colors.crust)
                    .border(1.0, theme.colors.border_subtle)
                    .child(
                        row()
                            .w_full()
                            .px(8.0)
                            .py(6.0)
                            .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                            .child(
                                text("Event payload")
                                    .font(theme.kit.ty.small_medium)
                                    .color(theme.colors.subtext0),
                            ),
                    )
                    .child(
                        col().w_full().padding(8.0).child(
                            text(pretty)
                                .font(theme.kit.ty.mono)
                                .color(theme.colors.subtext1)
                                .wrap()
                                .w_full(),
                        ),
                    ),
            );
    }

    doc.child(raw_section)
}

fn fact_kv_row(label: &str, value: String, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .gap(12.0)
        .items_start()
        .child(
            text(label.to_owned())
                .w(76.0)
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        )
        .child(
            text(value)
                .font(theme.kit.ty.small)
                .color(theme.colors.text)
                .wrap()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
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
                    .color(theme.colors.subtext0),
            )
            .child(
                text("·")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.overlay0),
            )
            .child(
                text(day_time_label(&run.opened_at))
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext0)
                    .help(full_time_label(&run.opened_at)),
            )
            .child(
                text("·")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.overlay0),
            )
            .child(
                text("from run")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            )
            .child(
                row()
                    .key(format!("run-again-source-{}", ra.from))
                    .px(4.0)
                    .py(2.0)
                    .radius(theme.kit.radius.xs)
                    .hover(theme.colors.surface0.alpha(0.65))
                    .cursor(Cursor::Pointer)
                    .prefetch_run(&source_run_id)
                    .on_press(move |s: &mut AppState| s.open_run_drawer(source_run_id.clone()))
                    .child(
                        text(short_id)
                            .font(theme.mono_sm())
                            .color(theme.colors.mauve),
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
                .color(theme.colors.subtext0),
        )
        .child(
            text("·")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0),
        )
        .child(
            text(day_time_label(&ap.approved_at))
                .font(theme.mono_sm())
                .color(theme.colors.subtext0)
                .help(full_time_label(&ap.approved_at)),
        );

    if let Some(ch) = channel {
        line = line
            .child(
                text("·")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.overlay0),
            )
            .child(
                text(ch)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
    }
    Some(line)
}
