//! The header of a run, on its page and in the drawer: what the run is about, its facts, and what
//! the operator can do.

mod card;
mod facts;
mod schedule;
mod state;
#[cfg(test)]
mod tests;

use rune::{El, InlineAlign, InlineBox, Span, col, icon, row, text};
use usine_rune_core::api::types::{AgentBrain, BoardItemLink, RunDetailView, is_pr_kind};

use super::actions::RunActions;
use super::{ResolvedTaskHeading, RunTarget, decode_event_item, resolve_run_task_heading};
use super::{harness_label_for, short_loop_name};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{brand_mark_el, refresh_warning};

pub(crate) use card::copy_icon;

/// The pull request of a run: the one that it opened, or the one that it is about.
pub(super) struct PullRequest {
    pub(super) number: u64,
    pub(super) url: String,
    pub(super) state: String,
}

/// What the header says about a run.
pub(super) struct RunHeader<'a> {
    pub(super) detail: &'a RunDetailView,
    pub(super) target: RunTarget,
    pub(super) state: &'a AppState,
    /// The issue that the work started from. Without one, the item that the run is on.
    pub(super) item: Option<ResolvedTaskHeading>,
    pub(super) pull_request: Option<PullRequest>,
    pub(super) schedule: Option<String>,
}

impl<'a> RunHeader<'a> {
    fn new(detail: &'a RunDetailView, target: RunTarget, state: &'a AppState) -> Self {
        let item = resolve_run_task_heading(detail, state);
        let schedule = item.is_none().then(|| {
            let zone = iana_time_zone::get_timezone().ok();
            schedule::schedule_words(&detail.event_payload, zone.as_deref())
        });
        Self {
            detail,
            target,
            state,
            item,
            pull_request: run_pull_request(detail, state),
            schedule: schedule.flatten(),
        }
    }

    /// The newest attempt's agent, else the saved one.
    fn brain(&self) -> &AgentBrain {
        let run = &self.detail.run;
        let latest = run.attempts.last();
        latest.map_or(&run.agent_brain, |attempt| &attempt.brain)
    }

    fn model_label(&self) -> Option<String> {
        model_label(self.brain())
    }

    fn loop_label(&self) -> String {
        let run = &self.detail.run;
        let name = short_loop_name(&run.loop_name);
        if run.loop_paused {
            format!("{name}, paused")
        } else {
            name.to_owned()
        }
    }

    /// Whether the pull request is what the operator goes to next, so that it has a button.
    pub(super) fn has_pull_request_button(&self) -> bool {
        self.pull_request.is_some()
            && matches!(self.detail.run.state.as_str(), "AwaitingCi" | "Succeeded")
    }

    fn title_el(&self) -> El {
        let theme = &self.state.theme;
        let run = &self.detail.run;
        let font = match self.target {
            RunTarget::Page => theme.heading_xl(),
            RunTarget::Drawer => theme.heading_lg(),
        };
        let number = match &self.item {
            Some(item) => format!("#{} ", item.number),
            None => String::new(),
        };
        let named = run_title(self.item.as_ref(), &run.loop_name);
        // With an item, the loop is a fact of its own.
        let paused = if run.loop_paused && self.item.is_none() {
            ", paused"
        } else {
            ""
        };
        let title = format!("{number}{named}{paused}");
        let muted = theme.colors.text_muted;
        let mut heading = text(title.clone())
            .key(match self.target {
                RunTarget::Page => "page-title",
                RunTarget::Drawer => "run-drawer-title",
            })
            .role("heading")
            .font(font)
            .color(theme.colors.text)
            .spans([Span::new(0, number.len()).weight(400.0).color(muted)])
            .max_lines(2)
            .help_when_truncated(title)
            .grow(1.0)
            .shrink()
            .min_w(0.0);
        if self.item.is_none() {
            let size = font.size * 0.9;
            heading = heading.inline(
                0,
                InlineBox::new(size + 6.0, size).align(InlineAlign::TextCenter),
                row()
                    .center_y()
                    .child(icon(&icons::LOOPS, size).color(muted).a11y_hidden()),
            );
        }
        heading
    }
}

/// The issue's title, or the loop while no title is known.
pub fn run_title<'a>(item: Option<&'a ResolvedTaskHeading>, loop_name: &'a str) -> &'a str {
    item.map(|item| item.title.as_str())
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| short_loop_name(loop_name))
}

/// The model and the effort, as the run has them.
pub(crate) fn model_label(brain: &AgentBrain) -> Option<String> {
    let parts = [brain.model.trim(), brain.effort.trim()];
    let parts: Vec<&str> = parts.into_iter().filter(|part| !part.is_empty()).collect();
    (!parts.is_empty()).then(|| parts.join(" "))
}

/// The harness's mark in a box as wide as an icon's.
pub(crate) fn harness_brand_mark(state: &AppState, harness: &str) -> Option<El> {
    let mark = state.capabilities.harness(harness)?.mark.as_ref()?;
    let label = harness_label_for(state, harness).to_owned();
    let named = row().shrink_by(0.0).role("img").label(label);
    Some(named.child(brand_mark_el(mark, &state.theme)))
}

/// [`harness_brand_mark`], or the harness's name when it has none.
pub(crate) fn harness_mark(state: &AppState, harness: &str) -> Option<El> {
    if let Some(mark) = harness_brand_mark(state, harness) {
        return Some(mark);
    }
    let label = harness_label_for(state, harness);
    let theme = &state.theme;
    (!label.is_empty()).then(|| {
        text(label.to_owned())
            .font(theme.kit.ty.ui)
            .color(theme.colors.text_muted)
            .shrink_by(0.0)
    })
}

fn run_pull_request(detail: &RunDetailView, state: &AppState) -> Option<PullRequest> {
    let run = &detail.run;
    let opened = run.pull_request_url.as_deref().and_then(|url| {
        let (_, number) = url.trim_end_matches('/').rsplit_once("/pull/")?;
        Some((number.parse().ok()?, url.to_owned()))
    });
    let awaited = || {
        let number = run.ci_wait.as_ref()?.pull_request;
        Some((number, pull_request_url(&run.repository, number)))
    };
    let known = known_item(state, |item| item.item_key == run.item_key);
    let snapshot = decode_event_item(&detail.event_payload);
    let settled = detail.settled_item_state.as_deref();
    let reviewed = || {
        if let Some(item) = known.filter(|item| is_pr_kind(&item.kind)) {
            return Some((item.number, item.url.clone()));
        }
        let of_event = snapshot.as_ref().filter(|item| is_pr_kind(item.wire_kind));
        if let Some(item) = of_event {
            return Some((item.number, item.url.clone()));
        }
        if !settled?.starts_with("pr-") {
            return None;
        }
        let (repository, number) = run.item_key.rsplit_once('#')?;
        let number = number.parse().ok()?;
        Some((number, pull_request_url(repository, number)))
    };
    let (number, url) = opened.or_else(awaited).or_else(reviewed)?;

    let key = format!("{}#{number}", run.repository);
    let state_now = known_item(state, |item| item.url == url || item.item_key == key)
        .map(|item| item.state.clone())
        .or_else(|| settled.filter(|_| run.item_key == key).map(str::to_owned))
        .or_else(|| {
            let item = snapshot.filter(|item| item.url == url)?;
            Some(item.wire_state.to_owned())
        });
    Some(PullRequest {
        number,
        url,
        state: state_now.unwrap_or_else(|| "pr-open".to_owned()),
    })
}

fn pull_request_url(repository: &str, number: u64) -> String {
    format!("https://github.com/{repository}/pull/{number}")
}

/// Finds an item among the tasks that the navigation and the boards have.
fn known_item(
    state: &AppState,
    matches: impl Fn(&BoardItemLink) -> bool,
) -> Option<&BoardItemLink> {
    let identities = state.overview.iter().flat_map(|o| o.identities());
    let cards = state
        .ordered_projects()
        .into_iter()
        .flat_map(|project| &project.board.lanes)
        .flat_map(|lane| lane.items());
    identities
        .flat_map(|identity| &identity.items)
        .chain(cards.flat_map(|card| &card.items))
        .find(|item| matches(item))
}

/// The header with its line of facts, its buttons, and its menu. The drawer adds its own
/// `window_controls` after the menu.
pub fn run_header_el(
    detail: &RunDetailView,
    target: RunTarget,
    state: &AppState,
    window_controls: Option<El>,
    overlays: &mut Vec<El>,
) -> El {
    let theme = &state.theme;
    let header = RunHeader::new(detail, target, state);
    let RunActions {
        refusal,
        buttons,
        menu,
        details,
    } = header.actions(overlays);
    let bar = |children: Vec<El>| {
        row()
            .gap(6.0)
            .center_y()
            .children(refusal_el(refusal.as_deref(), theme))
            .children(children)
    };
    let controls = row().gap(6.0).center_y().shrink_by(0.0);
    let (controls, below) = match target {
        RunTarget::Page => {
            let controls = controls.child(bar(buttons)).child(menu);
            (controls.key("run-page-actions"), None)
        }
        RunTarget::Drawer => {
            let has_row = refusal.is_some() || !buttons.is_empty();
            let below = has_row.then(|| bar(buttons).key("run-drawer-actions").flex_wrap());
            (controls.child(menu).children(window_controls), below)
        }
    };
    let title_row = row()
        .w_full()
        .gap(16.0)
        .items_start()
        .child(header.title_el())
        .child(controls);
    col()
        .key(format!("{}-header", target.key_prefix()))
        .w_full()
        .gap(8.0)
        .child(title_row)
        .child(header.facts_el(overlays))
        .children(below)
        .children(refresh_warning(state, theme))
        .children(details)
}

fn refusal_el(reason: Option<&str>, theme: &UsineTheme) -> Option<El> {
    reason.map(|reason| {
        text(reason.to_owned())
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted)
            .wrap()
            .shrink()
            .min_w(0.0)
            .max_w(380.0)
    })
}
