//! The card beside the row of a run: what the row has no room for.

use rune::{Align, El, Side, Span, Tx, col, icon, row, text};
use rune_kit::HoverCard;
use usine_rune_core::api::types::CurrentCallView;
use usine_rune_core::transcript::{ToolCategory, present_tool};

use super::{Item, Progress, Runs, card_anchor, state_mark, target_key};
use crate::state::{AppState, CardKind, Subject, clock_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::mount_hover_card;
use crate::ui::run::parts::{harness_mark, model_label, short_loop_name};
use crate::ui::shell::sidebar::LIST_PADDING;

const WIDTH: f32 = 288.0;
/// Between the row, which ends before the edge of the sidebar, and the card.
const GAP: f32 = LIST_PADDING + 12.0;
const ICON_GAP: f32 = 8.0;

/// Mounts the card of the row under the pointer. It goes with its row.
pub(in crate::ui::shell::sidebar) fn mount(
    state: &AppState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(owner) = state.hover_cards.open(CardKind::RunningRow) else {
        return;
    };
    let items = Runs::collect(state).items;
    let Some(item) = items.iter().find(|item| target_key(&item.target) == owner) else {
        return;
    };
    let card = HoverCard::new("sidebar-run-card")
        .width(WIDTH)
        .on_hover_tx(|s: &mut AppState, inside, tx: &mut Tx| {
            s.hover_cards.hover_card(inside, tx);
        })
        // The run page says all of it, so a screen reader hears only the row.
        .child(body(item, state, theme).padding(8.0).a11y_hidden());
    let place = (Side::Right, Align::Start, GAP);
    mount_hover_card(card, &card_anchor(owner), place, theme, overlays);
}

fn body(item: &Item, state: &AppState, theme: &UsineTheme) -> El {
    let muted = theme.colors.text_muted;
    let words = |label: String| text(label).font(theme.kit.ty.small).color(muted);
    let glyph = |glyph| icon(glyph, 14.0).color(muted);
    let mut lines = col().w_full().gap(6.0).child(
        text(item.subject.title().to_owned())
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text)
            .max_lines(3)
            .w_full()
            .pb(4.0),
    );
    let now = match &item.progress {
        Progress::Since { call, .. } => call.as_ref().map(|call| step(call, theme)),
        Progress::Waits { reason, .. } => reason.clone().map(|reason| {
            words(reason)
                .color(theme.colors.text)
                .max_lines(2)
                .shrink()
                .min_w(0.0)
        }),
    };
    if let Some(now) = now {
        lines = lines.child(line(state_mark(&item.progress, theme), now).items_start());
    }
    let scheduled = matches!(item.subject, Subject::Loop { number: None, .. });
    if let Some(name) = item.loop_name.as_deref().filter(|_| !scheduled) {
        let name = words(short_loop_name(name).to_owned()).truncate().shrink();
        lines = lines.child(line(glyph(&icons::LOOPS), name));
    }
    if let Some(brain) = &item.brain
        && let Some(model) = model_label(brain)
        && let Some(mark) = harness_mark(state, &brain.harness)
    {
        lines = lines.child(line(mark, words(model).truncate().shrink()));
    }
    if let Some(worker) = &item.worker {
        let started = item.started_at.as_deref().map(clock_label);
        let worker = row()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .gap(ICON_GAP)
            .justify_between()
            .child(words(worker.clone()).truncate().shrink().min_w(0.0))
            .children(started.map(|time| words(time).font(theme.tabular_xs()).shrink_by(0.0)));
        lines = lines.child(line(glyph(&icons::SERVER), worker));
    }
    lines
}

fn line(mark: El, content: El) -> El {
    let slot = row().min_w(16.0).h(16.0).center().shrink_by(0.0);
    row()
        .w_full()
        .gap(ICON_GAP)
        .center_y()
        .child(slot.child(mark))
        .child(content.min_w(0.0))
}

/// What the agent does now, such as `Reading src/main.rs`.
fn step(call: &CurrentCallView, theme: &UsineTheme) -> El {
    let shown = present_tool(&call.tool, Some(&call.input), None);
    let word = match shown.category {
        ToolCategory::Command => "Running".to_owned(),
        ToolCategory::Read => "Reading".to_owned(),
        ToolCategory::Edit => "Editing".to_owned(),
        ToolCategory::Write => "Writing".to_owned(),
        ToolCategory::Search => "Searching".to_owned(),
        ToolCategory::Agent => "Delegating".to_owned(),
        ToolCategory::Tool => format!("Running {}", shown.title),
    };
    let subject = shown.subject.split_whitespace().collect::<Vec<_>>();
    let line = format!("{word} {}", subject.join(" "));
    let subject = Span::new(word.len() + 1, line.len())
        .mono()
        .color(theme.colors.text);
    text(line)
        .font(theme.kit.ty.small)
        .color(theme.colors.text_muted)
        .spans([subject])
        .truncate()
        .shrink()
}
