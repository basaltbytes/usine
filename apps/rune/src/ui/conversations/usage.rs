use rune::{Cursor, El, Tx, col, row, text};
use rune_kit::{Placement, Popover};
use usine_rune_core::api::types::ConversationView;
use usine_rune_core::conversations::{ConversationUsage, conversation_usage};

use crate::state::{AppState, format_cost, format_int, format_tokens};
use crate::theme::{ThemedOverlay, UsineTheme};
use crate::ui::components::ProgressRing;

const TRIGGER: &str = "conversation-usage";

pub(super) fn trigger(
    conv: &ConversationView,
    usage: &ConversationUsage,
    theme: &UsineTheme,
) -> El {
    let id = conv.conversation.id.clone();
    let mut total = format!("{} tokens", format_tokens(usage.total.total_tokens));
    if let Some(cost) = usage.total.cost_usd {
        total.push_str(&format!(" · {}", format_cost(cost, false)));
    }
    let mut delta = Vec::new();
    if let Some(tokens) = usage.last_tokens {
        delta.push(format!("+{} tokens", format_tokens(tokens)));
    }
    if let Some(cost) = usage.last_cost {
        delta.push(format!("+{}", format_cost(cost, false)));
    }
    row()
        .key(TRIGGER)
        .center_y()
        .gap(6.0)
        .flex_wrap()
        .cursor(Cursor::Pointer)
        .hover(theme.colors.hover_subtle)
        .role("button")
        .label("Show token usage")
        .help(format!(
            "{} tokens · Show breakdown",
            format_int(usage.total.total_tokens)
        ))
        .on_press(move |s: &mut AppState| {
            s.conversation_ui.usage_open = Some(id.clone());
        })
        .child(text(total).font(theme.mono_sm()).color(theme.colors.text))
        .children((!delta.is_empty()).then(|| {
            text(format!("Last turn {}", delta.join(" · ")))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
        }))
}

pub(super) fn mount_overlay(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let Some(id) = &state.conversation_ui.usage_open else {
        return;
    };
    let Some(conv) = state
        .active_conversation
        .as_ref()
        .filter(|c| c.conversation.id == *id && state.is_conversation_viewed(id))
    else {
        return;
    };
    let Some(usage) = conversation_usage(&conv.turns) else {
        return;
    };
    let mut rows = vec![("Total tokens", usage.total.total_tokens)];
    if let Some(b) = usage.total.breakdown {
        rows.extend([
            ("Input", b.input),
            ("Cached input", b.cached_input),
            ("Cache writes", b.cache_write),
            ("Output", b.output),
        ]);
    }
    let body = col()
        .w_full()
        .gap(6.0)
        .padding(8.0)
        .children(rows.into_iter().map(|(label, n)| {
            row()
                .w_full()
                .justify_between()
                .child(
                    text(label)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_secondary),
                )
                .child(
                    text(format_int(n))
                        .font(theme.mono_sm())
                        .color(theme.colors.text),
                )
        }));
    Popover::new("conversation-usage-breakdown")
        .anchor_key(TRIGGER)
        .placement(Placement::BottomStart)
        .width(260.0)
        .open(true)
        .on_close(|s: &mut AppState| s.conversation_ui.usage_open = None)
        .child(body)
        .mount(theme, overlays);
}

pub(super) fn context_ring(
    state: &AppState,
    usage: &ConversationUsage,
    theme: &UsineTheme,
) -> Option<El> {
    let context = usage.total.context.as_ref().filter(|c| c.window > 0)?;
    let detail = format!(
        "{} of {} tokens in the context window",
        format_int(context.used),
        format_int(context.window)
    );
    Some(
        ProgressRing::new(
            "Context window",
            context.used as f32 / context.window as f32,
            detail.clone(),
        )
        .build(theme)
        .key("conversation-context")
        .help(detail)
        // The value says the same.
        .description("")
        // Tooltips of the app show on hover only, and nothing else shows these numbers.
        .help_open(state.conversation_ui.context_focused)
        .focusable(true)
        .on_focus_change(|s: &mut AppState, inside, tx: &mut Tx| {
            s.conversation_ui.context_focused = inside && tx.focus_visible();
        }),
    )
}
