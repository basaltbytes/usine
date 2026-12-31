//! The `github.labels` effects of a loop in `LoopDrawer`. They can only be edited as YAML.

use rune::{El, col, icon, row, text};
use usine_rune_core::flow::{EffectTarget, FlowLabel, FlowLoop, LabelEffect, label_effects};

use crate::theme::{UsineTheme, icons};
use crate::ui::components::Pill;
use crate::ui::loops::nodes::{
    OPENED_ISSUE, label_token_el, moment_icon, moment_icon_tone, moment_title_and_phrase,
    stream_icon, stream_short_label,
};

/// Renders one row for each moment of each effect: the moment, what the labels change on, and the
/// labels. Returns `None` for a loop without such an effect.
pub(super) fn effects_section(
    flow: &FlowLoop,
    labels: &[FlowLabel],
    theme: &UsineTheme,
) -> Option<El> {
    let effects = label_effects(flow);
    let rows: Vec<El> = effects
        .iter()
        .enumerate()
        .flat_map(|(index, effect)| {
            effect.on.iter().map(move |on| {
                effect_row(flow, effect, on, labels, theme)
                    .key(format!("drawer-effect-{index}-{on}"))
            })
        })
        .collect();
    (!rows.is_empty()).then(|| col().w_full().gap(6.0).children(rows))
}

fn effect_row(
    flow: &FlowLoop,
    effect: &LabelEffect,
    on: &str,
    labels: &[FlowLabel],
    theme: &UsineTheme,
) -> El {
    // A moment without a row on the canvas has no name there, so it shows as declared.
    let (glyph, tone, moment) = match effect.row(on) {
        Some(kind) => (
            moment_icon(&kind),
            moment_icon_tone(&kind, theme),
            moment_title_and_phrase(&kind).0,
        ),
        None => (&icons::TAG, theme.colors.text_muted, on.to_owned()),
    };
    let target = match effect.target {
        EffectTarget::OpenedIssue => OPENED_ISSUE.to_owned(),
        EffectTarget::Item | EffectTarget::PullRequest => {
            stream_short_label(&effect.item_stream(flow))
        }
    };
    let mut changes = row()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(6.0)
        .flex_wrap()
        .center_y();
    if !effect.changes_labels() {
        changes = changes.child(
            text("No label changes")
                .font(theme.kit.ty.small)
                .color(theme.detail_ink),
        );
    }
    for add in &effect.change.add {
        changes = changes.child(label_token_el(add, Some("+ "), false, labels, theme));
    }
    for remove in &effect.change.remove {
        changes = changes.child(label_token_el(remove, Some("− "), true, labels, theme));
    }
    row()
        .w_full()
        .min_h(30.0)
        .px(8.0)
        .py(4.0)
        .gap(8.0)
        .center_y()
        .child(
            row()
                .w(192.0)
                .gap(4.0)
                .center_y()
                .child(icon(glyph, 12.0).color(tone))
                .child(
                    text(moment.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .truncate()
                        .shrink()
                        .help(moment),
                )
                .child(
                    Pill::new(target)
                        .icon(
                            stream_icon(&effect.item_stream(flow)),
                            theme.colors.text_muted,
                        )
                        .compact()
                        .build(theme),
                ),
        )
        .child(changes)
}
