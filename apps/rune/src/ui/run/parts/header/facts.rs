//! The line of facts under the title of a run.

use rune::{Color, Cursor, El, Icon, Span, TextStyle, Tx, el, icon, row, text};
use usine_rune_core::api::types::{
    ApprovalDecision, ApprovalReason, AttemptOutcomeView, VerifiedIssueView,
};

use super::super::{
    RunTarget, harness_label_for, out_of_memory_line, run_item_ref_el, short_prefix, usage_fact_el,
};
use super::card::{cost_label, has_usage};
use super::state::{StateWord, attempt_time};
use super::{RunHeader, harness_mark};
use crate::commands::{OpensPage, ids};
use crate::state::{AppState, CardKind};
use crate::theme::icons;
use crate::ui::components::{item_state_icon, open_external_url, with_shortcut_help};

const ICON: f32 = 14.0;
/// Between the icon of a fact and its text.
const ICON_GAP: f32 = 6.0;
/// Between two lines of facts.
const LINE_GAP: f32 = 4.0;
/// The title of an issue that the run opened is cut from this width on.
const ISSUE_MAX_W: f32 = 340.0;

impl RunHeader<'_> {
    fn font(&self) -> TextStyle {
        self.state.theme.kit.ty.ui
    }

    fn key(&self, fact: &str) -> String {
        format!("{}-{fact}", self.target.key_prefix())
    }

    pub(super) fn facts_el(&self, overlays: &mut Vec<El>) -> El {
        let detail = self.detail;
        let gap = match self.target {
            RunTarget::Page => 16.0,
            RunTarget::Drawer => 12.0,
        };
        let mut facts = row()
            .key(self.key("facts"))
            .w_full()
            .gaps(LINE_GAP, gap)
            .center_y()
            .flex_wrap()
            .child(self.state_fact(overlays))
            .children(self.reason_fact());
        if let Some(worker) = &detail.worker {
            facts = facts.child(self.fact(&icons::SERVER, "Worker", worker.clone()));
        }
        facts = facts.children(self.pull_request_fact());
        if let Some(item) = &detail.run.item
            && (self.item.is_none() || item.source != "github")
        {
            facts = facts.children(run_item_ref_el(
                item,
                &self.key("item-ref"),
                &self.state.theme,
            ));
        }
        facts = facts
            .children(self.opened_issues())
            .children(self.loop_fact())
            .children(self.model_fact());
        if self.target == RunTarget::Page && has_usage(&detail.usage) {
            facts = facts.child(usage_fact_el(
                &detail.usage,
                &detail.run.attempts,
                self.target,
                cost_label(&detail.usage),
                self.state,
                overlays,
            ));
        }
        facts
    }

    fn state_fact(&self, overlays: &mut Vec<El>) -> El {
        let state = self.state;
        let theme = &state.theme;
        let run = &self.detail.run;
        let mut now = StateWord::of(self.detail, state);
        if let Some(progress) = state.board_ui.pending_run_actions.get(&run.id) {
            now.word.clone_from(progress);
        }
        let owner = self.key("state");
        self.mount_state_card(&owner, overlays);

        let attempt = run.attempts.last();
        let time =
            attempt.and_then(|attempt| attempt_time(attempt, format!("{owner}-{}", run.id), state));
        let name = match &time {
            Some((_, time)) => format!("{}, {time}", now.word),
            None => now.word.clone(),
        };
        let (hovered, focused) = (owner.clone(), owner.clone());
        let lit = state.hover_cards.is_open(CardKind::RunState, &owner);
        let time_ink = if lit {
            theme.row_detail_ink(true)
        } else {
            theme.colors.text_muted
        };
        let mut fact = row()
            .label(name)
            .key(owner.clone())
            .role("button")
            .mx(-4.0)
            .px(4.0)
            .gap(ICON_GAP)
            .center_y()
            .shrink_by(0.0)
            .radius(theme.kit.radius.xs)
            .focusable(true)
            .focus_ring(2.0, 0.0, theme.kit.c.border_focus)
            .on_hover_change(move |s: &mut AppState, inside, tx: &mut Tx| {
                // `HoverCards` calls `live_only` unless the open card changes.
                let cards = &mut s.hover_cards;
                if inside {
                    cards.enter(CardKind::RunState, &hovered, tx);
                } else {
                    cards.leave(CardKind::RunState, &hovered, tx);
                }
            })
            .on_focus_change(move |s: &mut AppState, inside, tx: &mut Tx| {
                let cards = &mut s.hover_cards;
                if inside && tx.focus_visible() {
                    cards.enter(CardKind::RunState, &focused, tx);
                } else {
                    cards.leave(CardKind::RunState, &focused, tx);
                }
            })
            .child(now.mark_el(theme))
            .child(
                text(now.word)
                    .key("word")
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.text)
                    .a11y_hidden(),
            )
            .children(time.map(|(time, _)| {
                time.font(theme.tabular_ui())
                    .color(time_ink)
                    .shrink_by(0.0)
                    .a11y_hidden()
            }));
        if lit {
            fact = fact.fill(theme.colors.surface.alpha(0.6));
        }
        fact
    }

    /// Why the run doesn't go on: what asks for its approval, its failure, or the run that took over.
    fn reason_fact(&self) -> Option<El> {
        let theme = &self.state.theme;
        let run = &self.detail.run;
        match run.state.as_str() {
            "Waiting" => {
                let decision = run.approval_decision.as_ref();
                let reason = decision.and_then(ApprovalDecision::reason)?;
                let target = self.target;
                Some(
                    link(self.approval_words(reason), theme.colors.text_muted)
                        .key(self.key("approval-reason"))
                        .label(reason.to_string())
                        .on_press(move |s: &mut AppState| target.show_trigger(s)),
                )
            }
            "Failed" => {
                let attempt = run.attempts.last()?;
                let failure = attempt
                    .outcome
                    .as_ref()
                    .and_then(AttemptOutcomeView::failure)?;
                let kills = attempt.out_of_memory.as_ref();
                let (title, message) = match kills.filter(|_| !failure.ended_by_agent()) {
                    Some(kills) => ("Out of memory", out_of_memory_line(kills)),
                    None => {
                        let harness = harness_label_for(self.state, &attempt.brain.harness);
                        (
                            failure.short_reason(),
                            failure.display_message(Some(harness)),
                        )
                    }
                };
                Some(
                    text(title)
                        .key(self.key("failure-reason"))
                        .font(self.font())
                        .color(theme.ink(theme.colors.run_failed))
                        .help(message),
                )
            }
            "HandedOff" => {
                let handoff = run.handoff.as_ref()?;
                let label = format!(
                    "{} run {}",
                    super::short_loop_name(&handoff.fix_loop),
                    short_prefix(&handoff.fix_run_id, 8)
                );
                let page = ids::RUN_OPEN.on(handoff.fix_run_id.as_str());
                let words = text(label.clone())
                    .font(self.font())
                    .color(theme.colors.text_muted);
                let chord = self.state.chord(page.clone());
                let fact = link(words, theme.colors.text_muted)
                    .key(self.key("handoff"))
                    .label(label)
                    .help(handoff.reason.clone())
                    .opens_page(page.clone())
                    .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                        s.follow_link(page.clone(), tx);
                    });
                Some(with_shortcut_help(fact, chord))
            }
            _ => None,
        }
    }

    fn approval_words(&self, reason: ApprovalReason<'_>) -> El {
        let theme = &self.state.theme;
        let said = reason.to_string();
        let strong = |from, to| Span::new(from, to).color(theme.colors.text);
        let spans = match reason {
            ApprovalReason::Label { label, actor } => {
                let mut spans = vec![strong(0, label.len())];
                if let Some(actor) = actor {
                    spans.push(strong(said.len() - actor.len(), said.len()));
                }
                spans
            }
            ApprovalReason::Words(_) => Vec::new(),
        };
        text(said)
            .font(self.font())
            .color(theme.colors.text_muted)
            .spans(spans)
            .truncate()
            .shrink()
            .min_w(0.0)
    }

    /// The pull request, unless a button or the title has it already.
    fn pull_request_fact(&self) -> Option<El> {
        let theme = &self.state.theme;
        let pull = self.pull_request.as_ref()?;
        let is_title = self
            .item
            .as_ref()
            .is_some_and(|item| item.number == pull.number);
        if is_title || self.has_pull_request_button() {
            return None;
        }
        let label = text(format!("#{}", pull.number))
            .font(self.font())
            .color(theme.colors.text_muted);
        let url = pull.url.clone();
        let tone = theme.colors.item_state_tone(&pull.state);
        Some(
            row()
                .key(self.key("pull-request"))
                .role("link")
                .label(format!("Pull request #{}", pull.number))
                .gap(4.0)
                .center_y()
                .shrink_by(0.0)
                .radius(theme.kit.radius.xs)
                .hover_group()
                .cursor(Cursor::Pointer)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &url, tx))
                .child(
                    icon(item_state_icon("pr", &pull.state), ICON)
                        .color(tone)
                        .a11y_hidden(),
                )
                .child(underlined(label, theme.colors.text_muted)),
        )
    }

    /// The issues that the run opened.
    fn opened_issues(&self) -> Vec<El> {
        let theme = &self.state.theme;
        let muted = theme.colors.text_muted;
        let issues = self.detail.run.issues.iter().enumerate();
        let fact = |(index, issue): (usize, &VerifiedIssueView)| {
            let label = format!("#{} {}", issue.number, issue.title);
            let url = issue.url.clone();
            let words = text(label.clone())
                .font(self.font())
                .color(muted)
                .truncate()
                .shrink()
                .min_w(0.0);
            row()
                .key(self.key(&format!("issue-{index}")))
                .role("link")
                .label(format!("Opened issue {label}"))
                .help(label)
                .gap(4.0)
                .center_y()
                .shrink()
                .min_w(0.0)
                .max_w(ISSUE_MAX_W)
                .radius(theme.kit.radius.xs)
                .hover_group()
                .cursor(Cursor::Pointer)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &url, tx))
                .child(icon(&icons::ISSUE, ICON).color(muted).a11y_hidden())
                .child(underlined(words, muted))
        };
        issues.map(fact).collect()
    }

    fn loop_fact(&self) -> Option<El> {
        let theme = &self.state.theme;
        if self.item.is_some() {
            return Some(self.fact(&icons::LOOPS, "Loop", self.loop_label()));
        }
        // The title is the loop.
        let schedule = self.schedule.clone()?;
        Some(
            text(schedule)
                .key(self.key("schedule"))
                .font(self.font())
                .color(theme.colors.text_muted),
        )
    }

    fn model_fact(&self) -> Option<El> {
        let theme = &self.state.theme;
        let harness = &self.brain().harness;
        let mark = harness_mark(self.state, harness);
        let model = self.model_label();
        if mark.is_none() && model.is_none() {
            return None;
        }
        let label = harness_label_for(self.state, harness);
        let help = [label, self.detail.run.agent.as_str()]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(", ");
        Some(
            row()
                .key(self.key("model"))
                .gap(ICON_GAP)
                .center_y()
                .shrink()
                .min_w(0.0)
                .help(help)
                .children(mark)
                .children(model.map(|model| {
                    text(model)
                        .font(self.font())
                        .color(theme.colors.text_muted)
                        .truncate()
                        .shrink()
                        .min_w(0.0)
                })),
        )
    }

    fn fact(&self, glyph: &'static Icon, name: &'static str, value: String) -> El {
        let ink = self.state.theme.colors.text_muted;
        row()
            .key(self.key(&name.to_lowercase()))
            .gap(ICON_GAP)
            .center_y()
            .shrink()
            .min_w(0.0)
            .help(name)
            .child(icon(glyph, ICON).color(ink).a11y_hidden())
            .child(
                text(value)
                    .font(self.font())
                    .color(ink)
                    .truncate()
                    .shrink()
                    .min_w(0.0),
            )
    }
}

/// A fact that a press opens, underlined under the pointer.
fn link(label: El, ink: Color) -> El {
    row()
        .role("link")
        .center_y()
        .shrink()
        .min_w(0.0)
        .hover_group()
        .cursor(Cursor::Pointer)
        .child(underlined(label, ink))
}

fn underlined(label: El, ink: Color) -> El {
    el().shrink().min_w(0.0).child(label).child(
        el().pin(Some(0.0), None, Some(0.0), Some(1.0))
            .h(1.0)
            .fill(ink)
            .group_opacity(0.0, 1.0)
            .a11y_hidden(),
    )
}
