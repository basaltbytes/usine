//! Task heading resolution, Run verdict, Run who (harness/agent/model), and live Duration.

use rune::{Cursor, El, Tx, icon, row, text};
use rune_kit::Callout;
use serde_json::Value;
use usine_rune_core::api::types::{
    AgentBrain, AttemptOutcomeView, FactoryOverview, ItemRef, PersonalTokenNotice, RunDetailView,
    RunDurationView, RunVerdict, RunView, VerifiedIssueView, result_parts, run_verdict_view,
};

use crate::state::{AppState, duration_label_web};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{brand_mark_el, open_external_url, state_dot};
use crate::ui::live_clock::duration_placeholder;

use super::harness_label_for;

// ---------------------------------------------------------------------------
// Task heading resolution (parity with apps/web/src/lib/runs/item.ts)
// ---------------------------------------------------------------------------

/// Decoded GitHub issue or pull request snapshot from a run's `event_payload`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventItemSnapshot {
    pub kind: &'static str,
    pub wire_kind: &'static str,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state_label: String,
    pub wire_state: &'static str,
    pub author: Option<String>,
    pub labels: Vec<String>,
    pub body: Option<String>,
}

/// Decodes the GitHub item snapshot embedded in `event_payload`, returning `None` for schedule
/// ticks or non-item payloads.
pub fn decode_event_item(payload: &Value) -> Option<EventItemSnapshot> {
    let obj = payload.as_object()?;
    let number = obj.get("number")?.as_u64()?;
    let title = obj.get("title")?.as_str()?.to_owned();
    let url = obj.get("url")?.as_str()?.to_owned();
    let raw_state = obj.get("state")?.as_str()?;

    let is_pr = url.contains("/pull/");
    let kind = if is_pr { "Pull request" } else { "Issue" };
    let wire_kind = if is_pr { "pr" } else { "issue" };
    let state_label = title_case_word(raw_state);
    let wire_state = match (is_pr, state_label.as_str()) {
        (false, "Open") => "issue-open",
        (false, "Closed") => "issue-closed",
        (true, "Open") => "pr-open",
        (true, "Closed") => "pr-closed",
        (true, "Merged") => "pr-merged",
        (true, _) => "pr-open",
        (false, _) => "issue-open",
    };

    let author = obj
        .get("author")
        .and_then(|a| a.get("login"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let labels: Vec<String> = obj
        .get("labels")
        .and_then(|l| l.get("nodes"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|node| node.get("name").and_then(Value::as_str))
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let body = obj
        .get("body")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(ToOwned::to_owned);

    Some(EventItemSnapshot {
        kind,
        wire_kind,
        number,
        title,
        url,
        state_label,
        wire_state,
        author,
        labels,
        body,
    })
}

fn title_case_word(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    let mut chars = lower.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::with_capacity(lower.len());
    for upper in first.to_uppercase() {
        out.push(upper);
    }
    out.push_str(chars.as_str());
    out
}

/// Resolved GitHub task heading shown under a Run's loop name and clickable to open `TaskDetail`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedTaskHeading {
    pub kind: String,
    pub state: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub repository: String,
}

/// Resolves a Run's Task heading from `overview.identities`, board cards, `event_payload`, or
/// `run.item_key`. Returns `None` for schedule runs that have no GitHub item key.
pub fn resolve_run_task_heading(
    detail: &RunDetailView,
    state: &AppState,
) -> Option<ResolvedTaskHeading> {
    let run = &detail.run;

    // 1. Overview identities (authoritative task identity including originating issue).
    if let Some(overview) = &state.overview {
        let identities = match overview {
            FactoryOverview::Ready { identities, .. }
            | FactoryOverview::NeedsSetup { identities, .. } => identities,
        };
        if let Some(identity) = identities.iter().find(|id| {
            id.item_key == run.item_key || id.items.iter().any(|m| m.item_key == run.item_key)
        }) {
            if let Some(origin) = identity
                .items
                .iter()
                .filter(|m| m.kind == "issue")
                .min_by_key(|m| m.number)
                .or_else(|| identity.items.iter().min_by_key(|m| m.number))
            {
                return Some(ResolvedTaskHeading {
                    kind: origin.kind.clone(),
                    state: origin.state.clone(),
                    number: origin.number,
                    title: origin.title.clone(),
                    url: origin.url.clone(),
                    repository: identity.repository.clone(),
                });
            }
            return Some(ResolvedTaskHeading {
                kind: identity.kind.clone(),
                state: identity.state.clone(),
                number: identity.number,
                title: identity.title.clone(),
                url: identity.url.clone(),
                repository: identity.repository.clone(),
            });
        }
    }

    // 2. Loaded project board cards.
    for project in state.ordered_projects() {
        for lane in &project.board.lanes {
            if let Some(card) = lane.items().iter().find(|c| {
                c.item_key == run.item_key || c.items.iter().any(|m| m.item_key == run.item_key)
            }) {
                if let Some(origin) = card.origin_item() {
                    return Some(ResolvedTaskHeading {
                        kind: origin.kind.clone(),
                        state: origin.state.clone(),
                        number: origin.number,
                        title: origin.title.clone(),
                        url: origin.url.clone(),
                        repository: card.repository.clone(),
                    });
                }
                return Some(ResolvedTaskHeading {
                    kind: card.kind.clone(),
                    state: card.state.clone(),
                    number: card.number,
                    title: card.title.clone(),
                    url: card.url.clone(),
                    repository: card.repository.clone(),
                });
            }
        }
    }

    // 3. Trigger event payload snapshot.
    if let Some(snapshot) = decode_event_item(&detail.event_payload) {
        let state_str = detail
            .settled_item_state
            .clone()
            .unwrap_or_else(|| snapshot.wire_state.to_owned());
        return Some(ResolvedTaskHeading {
            kind: snapshot.wire_kind.to_owned(),
            state: state_str,
            number: snapshot.number,
            title: snapshot.title,
            url: snapshot.url,
            repository: run.repository.clone(),
        });
    }

    // 4. Fallback: parse `<owner>/<repo>#<number>` from `run.item_key`.
    let (repo_part, num_str) = run.item_key.rsplit_once('#')?;
    let number = num_str.parse::<u64>().ok()?;
    let settled = detail.settled_item_state.as_deref();
    let is_pr = settled.is_some_and(|s| s.starts_with("pr-"))
        || run
            .pull_request_url
            .as_deref()
            .is_some_and(|u| u.ends_with(&format!("/pull/{number}")));
    let kind = if is_pr { "pr" } else { "issue" };
    let state_str = settled.unwrap_or(if is_pr { "pr-open" } else { "issue-open" });
    let repo = if repo_part.is_empty() {
        run.repository.as_str()
    } else {
        repo_part
    };
    Some(ResolvedTaskHeading {
        kind: kind.to_owned(),
        state: state_str.to_owned(),
        number,
        title: String::new(),
        url: format!("https://github.com/{repo}/issues/{number}"),
        repository: repo.to_owned(),
    })
}

// ---------------------------------------------------------------------------
// RunVerdict, RunWho, Duration
// ---------------------------------------------------------------------------

/// Computes the concise verdict for `run` from its state, last attempt outcome, and result marker.
fn verdict_for_run(run: &RunView) -> RunVerdict {
    let ended_outcome = run
        .attempts
        .last()
        .and_then(|att| att.outcome.as_ref())
        .and_then(AttemptOutcomeView::succeeded_outcome);
    let parsed_outcome = run
        .result_message
        .as_deref()
        .and_then(|msg| result_parts(msg).outcome);
    let named = ended_outcome.or(parsed_outcome.as_deref());
    run_verdict_view(&run.state, named)
}

fn verdict_mark(verdict: &RunVerdict, theme: &UsineTheme) -> El {
    if verdict.state == "Failed" {
        icon(&icons::CLOSE, 12.0)
            .color(theme.colors.run_failed)
            .a11y_hidden()
    } else {
        state_dot(verdict.state, theme)
    }
}

/// Renders the status sentence alongside any named outcome.
pub fn run_state_line_el(detail: &RunDetailView, theme: &UsineTheme) -> El {
    let verdict = verdict_for_run(&detail.run);
    row()
        .key("run-state-line")
        .gap(6.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .child(verdict_mark(&verdict, theme))
        .child(
            text(super::state_line::run_state_line(detail))
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .shrink()
                .min_w(0.0)
                .wrap(),
        )
        .children((verdict.state == "outcome").then(|| {
            text(verdict.label)
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .wrap()
                .shrink()
        }))
}

/// Renders a Run's verdict mark (cross for `Failed`, semantic dot otherwise) and concise label.
pub fn run_verdict_el(verdict: &RunVerdict, theme: &UsineTheme) -> El {
    row()
        .gap(6.0)
        .center_y()
        .child(verdict_mark(verdict, theme))
        .child(
            text(verdict.label.clone())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text),
        )
}

/// Renders the dynamic harness brand mark (from `state.capabilities`), agent name, and mono
/// model + effort summary.
pub fn run_who_el(agent: &str, brain: &AgentBrain, state: &AppState, theme: &UsineTheme) -> El {
    let harness_pres = state.capabilities.harness(&brain.harness);
    let label = harness_label_for(state, &brain.harness);

    let mark_or_label = if let Some(mark) = harness_pres.and_then(|h| h.mark.as_ref()) {
        Some(
            row()
                .center_y()
                .help(label.to_owned())
                .label(label.to_owned())
                .child(brand_mark_el(mark, theme)),
        )
    } else if !label.is_empty() {
        Some(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        )
    } else {
        None
    };

    let spec = match (
        brain.model.trim().is_empty(),
        brain.effort.trim().is_empty(),
    ) {
        (false, false) => Some(format!("– {} {}", brain.model, brain.effort)),
        (false, true) => Some(format!("– {}", brain.model)),
        (true, false) => Some(format!("– {}", brain.effort)),
        (true, true) => None,
    };

    row()
        .gap(6.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .children(mark_or_label.map(|m| m.shrink_by(0.0)))
        .child(
            text(agent.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
        .children(spec.map(|s| {
            text(s)
                .font(theme.mono_sm())
                .color(theme.colors.text_faint)
                .truncate()
                .shrink()
                .min_w(0.0)
        }))
}

/// Renders total attempt duration, ticking live via `LiveText` while an attempt is running.
pub fn duration_fact_el(
    duration: &RunDurationView,
    run_id: &str,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let prefix = if duration.unmeasured > 0 {
        "at least "
    } else {
        ""
    };
    let tooltip = if duration.unmeasured == 0 {
        "Total attempt time".to_owned()
    } else {
        let noun = if duration.unmeasured == 1 {
            "attempt"
        } else {
            "attempts"
        };
        format!(
            "{} {noun} not counted: no recorded end time",
            duration.unmeasured
        )
    };

    if let Some(since) = duration.running_since.as_deref() {
        let handle = state.live_clocks.bind_duration(
            format!("run-duration-{run_id}"),
            since,
            duration.ended_millis,
            prefix,
            "",
            None,
            state.deterministic_now_ms,
        );
        return text(duration_placeholder(prefix, ""))
            .font(theme.mono_sm())
            .color(theme.colors.text_muted)
            .help(tooltip)
            .live_text(&handle);
    }

    let formatted = if duration.ended_millis == 0 {
        "—".to_owned()
    } else {
        duration_label_web(duration.ended_millis)
    };
    let label = if duration.unmeasured > 0 && duration.ended_millis > 0 {
        format!("{prefix}{formatted}")
    } else {
        formatted
    };

    text(label)
        .font(theme.mono_sm())
        .color(theme.colors.text_muted)
        .help(tooltip)
}

/// Renders a non-GitHub or fallback [`ItemRef`] label chip, clickable when `item.url` is set.
pub fn run_item_ref_el(item: &ItemRef, key: &str, theme: &UsineTheme) -> Option<El> {
    let label = item.label.trim();
    if label.is_empty() {
        return None;
    }
    let source_prefix = (!item.source.trim().is_empty()).then(|| item.source.clone());
    let mut chip = row()
        .key(key)
        .gap(6.0)
        .center_y()
        .px(6.0)
        .py(2.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.surface.alpha(0.65))
        .border(1.0, theme.colors.border_subtle);

    if let Some(src) = source_prefix {
        chip = chip.child(
            text(src)
                .font(theme.mono_sm())
                .color(theme.colors.text_faint),
        );
    }
    chip = chip.child(
        text(label.to_owned())
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text_secondary)
            .truncate()
            .shrink(),
    );

    if let Some(url) = item.url.as_deref().filter(|u| !u.trim().is_empty()) {
        let href = url.to_owned();
        chip = chip
            .role("button")
            .label(label.to_owned())
            .hover(theme.colors.surface)
            .cursor(Cursor::Pointer)
            .help(format!("Open {label}"))
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &href, tx))
            .child(
                icon(&icons::EXTERNAL, 11.0)
                    .color(theme.colors.text_faint)
                    .a11y_hidden(),
            );
    }
    Some(chip)
}

/// Renders compact clickable verified issue chips opened by an agent during a run (`#1670`).
pub fn run_issues_strip_el(
    issues: &[VerifiedIssueView],
    key_prefix: &str,
    theme: &UsineTheme,
) -> Option<El> {
    if issues.is_empty() {
        return None;
    }
    let mut strip = row()
        .key(format!("{key_prefix}-issues"))
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            text("Opened issues")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );

    for (idx, issue) in issues.iter().enumerate() {
        let href = issue.url.clone();
        let chip_label = format!("#{} {}", issue.number, issue.title);
        let mut chip = row()
            .key(format!("{key_prefix}-issue-{idx}"))
            .h(22.0)
            .px(6.0)
            .gap(4.0)
            .center_y()
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.surface.alpha(0.75))
            .border(1.0, theme.colors.border_subtle)
            .child(
                text(format!("#{}", issue.number))
                    .font(theme.mono_sm())
                    .color(theme.colors.accent),
            )
            .child(
                text(issue.title.clone())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text)
                    .truncate()
                    .max_w(260.0),
            );
        if !href.trim().is_empty() {
            chip = chip
                .role("button")
                .label(chip_label.clone())
                .help(format!("Open {chip_label}"))
                .hover(theme.colors.surface)
                .cursor(Cursor::Pointer)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &href, tx))
                .child(
                    icon(&icons::EXTERNAL, 10.0)
                        .color(theme.colors.text_faint)
                        .a11y_hidden(),
                );
        }
        strip = strip.child(chip);
    }

    Some(strip)
}

/// Renders a compact muted badge identifying the operator's personal GitHub token used by a run.
pub fn personal_token_badge_el(pt: &PersonalTokenNotice, key: &str, theme: &UsineTheme) -> El {
    let tip = if pt.permissions.trim().is_empty() {
        format!("Attempts authenticate with @{}'s personal token.", pt.login)
    } else {
        format!(
            "Attempts authenticate with @{}'s personal token ({}).",
            pt.login, pt.permissions
        )
    };
    let label = if pt.permissions.trim().is_empty() {
        format!("Personal token @{}", pt.login)
    } else {
        format!("Personal token @{} · {}", pt.login, pt.permissions)
    };
    row()
        .key(key)
        .h(20.0)
        .px(6.0)
        .gap(4.0)
        .center_y()
        .radius(999.0)
        .fill(theme.colors.surface.alpha(0.75))
        .border(1.0, theme.colors.border_subtle)
        .help(tip)
        .child(
            icon(&icons::KEY, 11.0)
                .color(theme.colors.text_muted)
                .a11y_hidden(),
        )
        .child(
            text(label)
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        )
}

pub fn personal_token_warning_el(pt: &PersonalTokenNotice, theme: &UsineTheme) -> El {
    let login = &pt.login;
    let mut warning = Callout::warning()
        .icon(&icons::KEY)
        .description(format!(
            "Attempts use {login}'s GitHub token: access to every repository {login} can access, no expiry"
        ));
    if pt.permissions == "read" {
        warning = warning.child(
            text("With permissions: read, only the pre-push hook stops pushes; nothing stops writes through the GitHub API")
                .font(theme.kit.ty.small)
                .color(theme.colors.text)
                .wrap()
                .w_full(),
        );
    }
    warning.build(&theme.kit).key("run-personal-token-warning")
}
