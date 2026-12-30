//! The sections of `LoopDrawer` for members who can't edit the loop, with each field as a fact.

use rune::{El, ScrollSpec, col, row, text};
use rune_kit::ScrollBar;
use usine_rune_core::flow::{FlowLabel, FlowLoop, FlowStream, same_label, short_name};

use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{fact_row, label_pill, surface_card};
use crate::ui::loops::drawer::task::{agent_label, prompt_heading, prompt_text};
use crate::ui::loops::drawer::triggers::streams;
use crate::ui::loops::fields::priority_text;
use crate::ui::loops::state::ApprovalMode;

/// Renders a fact whose value is one line of text.
pub(super) fn text_fact(label: &str, value: impl Into<String>, theme: &UsineTheme) -> El {
    let value = value.into();
    let line = text(value.clone())
        .font(theme.kit.ty.ui)
        .color(theme.colors.text)
        .truncate()
        .help(value);
    fact_row(label, line, theme)
}

/// Renders a fact whose value takes the lines below its label.
fn block_fact(label: &str, value: El, theme: &UsineTheme) -> El {
    col()
        .w_full()
        .py(5.0)
        .gap(6.0)
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        )
        .child(value)
}

fn code_block(source: &str, theme: &UsineTheme) -> El {
    text(source.to_owned())
        .font(theme.mono_sm())
        .color(theme.colors.text)
        .wrap_anywhere()
        .w_full()
}

fn labels_fact(label: &str, names: &[String], declared: &[FlowLabel], theme: &UsineTheme) -> El {
    if names.is_empty() {
        return text_fact(label, "None", theme);
    }
    let pills = names.iter().map(|name| {
        let color = declared
            .iter()
            .find(|entry| same_label(&entry.name, name))
            .map(|entry| entry.accent_hex.as_str());
        label_pill(name, color).build(theme)
    });
    let pills = row().w_full().gap(4.0).flex_wrap().children(pills);
    block_fact(label, pills, theme)
}

/// Section 1: what starts the loop.
pub(super) fn trigger_facts(
    state: &AppState,
    flow: &FlowLoop,
    declared: &[FlowLabel],
    theme: &UsineTheme,
) -> El {
    let (stream, labels) = streams::facts(state, flow, theme);
    let mut facts = stream;
    if labels {
        facts = facts
            .child(labels_fact(
                "Starts on items with",
                &flow.label,
                declared,
                theme,
            ))
            .child(labels_fact(
                "Skips items with",
                &flow.without,
                declared,
                theme,
            ));
    }
    facts.child(match flow.condition.as_deref() {
        Some(condition) => block_fact("Condition (CEL)", code_block(condition, theme), theme),
        None => text_fact("Condition (CEL)", "None", theme),
    })
}

/// Section 2: the agent that runs the loop, and its prompt.
pub(super) fn task_facts(state: &AppState, flow: &FlowLoop, theme: &UsineTheme) -> El {
    let agent = state
        .configuration
        .as_ref()
        .and_then(|config| config.agents.iter().find(|agent| agent.name == flow.agent));
    let missing = agent.is_none().then(|| {
        text(format!(
            "{} isn't in the roster, so the loop can't start a run.",
            flow.agent
        ))
        .font(theme.kit.ty.small)
        .color(theme.ink(theme.colors.warning))
        .wrap()
    });
    let prompt = surface_card(col(), theme)
        .key("drawer-prompt-text")
        .w_full()
        .max_h(220.0)
        .padding(8.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(prompt_text(&flow.body, "Empty prompt.", theme))
        .scroll_bar_styled(theme.scroll_bar());
    col()
        .w_full()
        .gap(6.0)
        .child(text_fact(
            "Agent",
            agent.map_or_else(|| flow.agent.clone(), agent_label),
            theme,
        ))
        .children(missing)
        .child(prompt_heading(&flow.body, theme))
        .child(prompt)
}

/// Returns the exact length of a timeout, such as `30 min` or `1 min 30s`.
fn timeout_text(seconds: u64) -> String {
    match (seconds / 60, seconds % 60) {
        (0, rest) => format!("{rest}s"),
        (minutes, 0) => format!("{minutes} min"),
        (minutes, rest) => format!("{minutes} min {rest}s"),
    }
}

/// Section 4: the settings that decide how the loop's runs behave.
pub(super) fn settings_facts(state: &AppState, flow: &FlowLoop, theme: &UsineTheme) -> El {
    let mut facts = col().w_full();
    if streams::takes_items(state, &flow.stream) {
        let shared = flow.item.as_deref() == Some("shared");
        let access = if shared { "Shared" } else { "Exclusive" };
        facts = facts.child(text_fact("Item access", access, theme));
    }
    facts = facts.child(match ApprovalMode::of(&flow.approval) {
        ApprovalMode::None => text_fact("Approval", "Not required", theme),
        ApprovalMode::Required => text_fact("Approval", "Always required", theme),
        ApprovalMode::Condition => block_fact(
            "Approval condition (CEL)",
            code_block(&flow.approval, theme),
            theme,
        ),
    });
    let waits = if flow.ci.is_some() { "Yes" } else { "No" };
    facts = facts.child(text_fact(
        "Wait for CI after the agent pushes",
        waits,
        theme,
    ));
    if let Some(ci) = &flow.ci {
        facts = facts
            .child(text_fact("Fix loop", short_name(&ci.fix_loop), theme))
            .child(text_fact(
                "Timeout",
                timeout_text(ci.timeout_seconds),
                theme,
            ));
    }
    let writes = if flow.permissions == "read" {
        "Read"
    } else {
        "Write"
    };
    facts = facts
        .child(text_fact("Cycle limit", flow.max_cycles.to_string(), theme))
        .child(text_fact("Permissions", writes, theme));
    if flow.stream == FlowStream::Pr {
        let check = flow.check.as_deref().unwrap_or("None");
        facts = facts.child(text_fact("Check run", check, theme));
    }
    let priority = match flow.priority.as_ref() {
        None => "0".to_owned(),
        set => priority_text(set),
    };
    let selector = flow.selector.as_ref();
    let workers = state
        .configuration
        .as_ref()
        .filter(|configuration| configuration.shows_worker_targets())
        .map(|configuration| {
            configuration
                .eligible_workers(flow.workers.as_deref(), &flow.agent)
                .map_or_else(|| "Any worker".to_owned(), |names| names.join(", "))
        });
    let repositories = match selector.and_then(|selector| selector.repos.as_deref()) {
        Some(names) if !names.is_empty() => names.join(", "),
        _ => "All project repositories".to_owned(),
    };
    facts = facts
        .child(text_fact("Priority", priority, theme))
        .child(text_fact("Step", flow.step.clone(), theme))
        .children(workers.map(|workers| text_fact("Workers", workers, theme)))
        .child(text_fact("Repositories", repositories, theme));
    match selector.and_then(|selector| selector.tags.as_deref()) {
        Some(tags) if !tags.is_empty() => facts.child(text_fact("Tags", tags.join(", "), theme)),
        _ => facts,
    }
}
