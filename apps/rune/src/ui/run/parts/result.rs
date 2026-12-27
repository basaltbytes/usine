//! `ResultMessage`, salvage branch status line, and out-of-memory kill warning callout.

use rune::{El, col, text};
use serde_json::Value;
use usine_rune_core::api::types::{OutOfMemoryKillsView, result_parts};

use crate::state::AppState;
use crate::theme::{UsineTheme, tone_border};
use crate::ui::components::compact_empty_state;

use super::{run_markdown_el, short_prefix};

struct ParsedCiWait {
    pull_request: u64,
    head: String,
    on_green: Vec<ParsedCiLabelMutation>,
}

struct ParsedCiLabelMutation {
    item: u64,
    add: Vec<String>,
    remove: Vec<String>,
}

fn parse_result_ci_wait(raw: &str) -> Option<ParsedCiWait> {
    const TAG: &str = "[usine:awaiting-ci]";
    let lines: Vec<&str> = raw.lines().collect();
    let idx = lines.iter().position(|line| line.starts_with(TAG))?;
    let same_line = lines[idx].strip_prefix(TAG)?.trim();
    let json_str = if same_line.starts_with('{') && same_line.ends_with('}') {
        same_line
    } else {
        let next = lines.get(idx + 1)?.trim();
        if next.starts_with('{') && next.ends_with('}') {
            next
        } else {
            return None;
        }
    };

    let val: Value = serde_json::from_str(json_str).ok()?;
    let pull_request = val.get("pull_request")?.as_u64()?;
    let head = val.get("head")?.as_str()?.to_owned();
    let on_green: Vec<ParsedCiLabelMutation> = val
        .get("on_green")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|entry| {
                    let payload = entry
                        .get("effect")
                        .and_then(Value::as_str)
                        .filter(|e| *e == "github.labels")
                        .and_then(|_| entry.get("args"))
                        .unwrap_or(entry);
                    let item = payload.get("item")?.as_u64()?;
                    let add = payload
                        .get("add")
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(Value::as_str)
                                .map(ToOwned::to_owned)
                                .collect()
                        })
                        .unwrap_or_default();
                    let remove = payload
                        .get("remove")
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(Value::as_str)
                                .map(ToOwned::to_owned)
                                .collect()
                        })
                        .unwrap_or_default();
                    Some(ParsedCiLabelMutation { item, add, remove })
                })
                .collect()
        })
        .unwrap_or_default();

    Some(ParsedCiWait {
        pull_request,
        head,
        on_green,
    })
}

/// Renders a succeeded Run's cleaned result message (stripping usine protocol markers) plus any
/// CI-passed summary embedded in `[usine:awaiting-ci]`.
pub fn result_message_el(raw: &str, repository: &str, state: &AppState, theme: &UsineTheme) -> El {
    let parts = result_parts(raw);
    let ci_wait = parse_result_ci_wait(raw);

    if parts.text.is_empty() && ci_wait.is_none() {
        return compact_empty_state("No result message", theme);
    }

    let mut stack = col().w_full().gap(12.0);
    if !parts.text.is_empty() {
        stack = stack.child(run_markdown_el(
            &parts.text,
            repository,
            state,
            "run-result-markdown",
            false,
            theme,
        ));
    }

    if let Some(wait) = ci_wait {
        let head_short = short_prefix(&wait.head, 7);
        let mut ci_col = col().w_full().gap(4.0).child(
            text(format!(
                "Pushed {head_short} to #{}. CI passed.",
                wait.pull_request
            ))
            .font(theme.kit.ty.ui)
            .color(theme.colors.text)
            .wrap(),
        );
        for mutation in &wait.on_green {
            for label in &mutation.add {
                ci_col = ci_col.child(
                    text(format!("Added {label} to #{}", mutation.item))
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted),
                );
            }
            for label in &mutation.remove {
                ci_col = ci_col.child(
                    text(format!("Removed {label} from #{}", mutation.item))
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted),
                );
            }
        }
        stack = stack.child(ci_col);
    }

    stack
}

/// Renders a summary line describing an attempt's salvage branch or retained worktree status.
pub fn salvage_line_el(salvage: Option<&Value>, theme: &UsineTheme) -> El {
    let line = match salvage {
        None | Some(Value::Null) => "No salvage branch".to_owned(),
        Some(val) => {
            let tag = val.get("_tag").and_then(Value::as_str).unwrap_or("");
            let git_ref = val.get("ref").and_then(Value::as_str).unwrap_or("");
            let commit = val
                .get("commit")
                .and_then(Value::as_str)
                .map(|c| short_prefix(c, 7))
                .unwrap_or_default();
            let path = val.get("path").and_then(Value::as_str).unwrap_or("");
            let message = val.get("message").and_then(Value::as_str).unwrap_or("");
            match tag {
                "Pushed" => format!("Unfinished work pushed to {git_ref} at {commit}"),
                "PartlyPushed" => format!(
                    "Unfinished work pushed to {git_ref} at {commit}, except files kept at {path}. {message}"
                ),
                "Retained" => format!(
                    "Salvage incomplete: unfinished work at {path}, retried at each startup while the worker is configured. Last error: {message}"
                ),
                "Rejected" => format!(
                    "Salvage rejected: unfinished work at {path}. The remote refused its push, so startup doesn't retry it until its commit changes. Error: {message}"
                ),
                _ => "No salvage branch".to_owned(),
            }
        }
    };

    text(line)
        .font(theme.kit.ty.small)
        .color(theme.colors.text_muted)
        .wrap()
        .w_full()
}

pub fn out_of_memory_line(oom: &OutOfMemoryKillsView) -> String {
    let noun = if oom.kills == 1 {
        "process"
    } else {
        "processes"
    };
    format!(
        "The kernel killed {} {noun} for memory across containers in this attempt. The last container with recorded kills had a {} MiB memory limit",
        oom.kills, oom.memory_mib
    )
}

/// Renders an out-of-memory kernel kill warning callout with recorded host PIDs.
pub fn out_of_memory_el(oom: &OutOfMemoryKillsView, theme: &UsineTheme) -> El {
    let headline = out_of_memory_line(oom);

    let mut box_el = col()
        .key("run-oom-warning")
        .w_full()
        .padding(8.0)
        .gap(6.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.warning.alpha(0.10))
        .border(1.0, tone_border(theme.colors.warning))
        .child(
            text(headline)
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.warning))
                .wrap()
                .w_full(),
        );

    if !oom.processes.is_empty() {
        let mut procs = col().w_full().gap(2.0).child(
            text("Killed processes (kernel task names)")
                .font(theme.kit.ty.small_medium)
                .color(theme.ink(theme.colors.warning)),
        );
        for proc_entry in &oom.processes {
            procs = procs.child(
                text(format!(
                    "• {} (host PID {})",
                    proc_entry.command, proc_entry.pid
                ))
                .font(theme.mono_sm())
                .color(theme.ink(theme.colors.warning)),
            );
        }
        box_el = box_el.child(procs);
    }

    let recorded = oom.processes.len() as u64;
    if recorded < oom.kills {
        let missing = oom.kills - recorded;
        let kill_noun = if missing == 1 { "kill" } else { "kills" };
        box_el = box_el.child(
            text(format!(
                "Process details unavailable for {missing} {kill_noun}."
            ))
            .font(theme.kit.ty.small)
            .color(theme.ink(theme.colors.warning)),
        );
    }

    box_el
}
