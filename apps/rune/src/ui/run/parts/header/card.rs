//! The card of the state: every fact of the run by name.

use rune::{Align, El, Side, Tx, col, icon, row, text};
use rune_kit::HoverCard;
use usine_rune_core::api::types::RunUsageView;
use usine_rune_core::transcript::elapsed_ms_label;

use super::super::state_line::state_sentence;
use super::super::{RunTarget, short_prefix};
use super::{RunHeader, harness_mark};
use crate::state::{AppState, CardKind, day_time_label, format_cost, format_tokens};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::mount_hover_card;

const WIDTH: f32 = 256.0;
const NAME_GAP: f32 = 24.0;

impl RunHeader<'_> {
    pub(super) fn mount_state_card(&self, owner: &str, overlays: &mut Vec<El>) {
        let state = self.state;
        if !state.hover_cards.is_open(CardKind::RunState, owner) {
            return;
        }
        let card = HoverCard::new(format!("{}-state-card", self.target.key_prefix()))
            .width(WIDTH)
            .label("Run details")
            .on_hover_tx(|s: &mut AppState, inside, tx: &mut Tx| {
                s.hover_cards.hover_card(inside, tx);
            })
            .child(self.card_body().padding(8.0));
        mount_hover_card(
            card,
            owner,
            (Side::Bottom, Align::Start, 4.0),
            &state.theme,
            overlays,
        );
    }

    fn card_body(&self) -> El {
        let theme = &self.state.theme;
        let detail = self.detail;
        let run = &detail.run;
        let brain = self.brain();
        let value = |value: String| small(value, theme);
        let named = |name, value| fact(name, value, theme);

        let mut facts = col().w_full().gap(6.0);
        if self.item.is_some() {
            facts = facts.child(named("Loop", value(self.loop_label())));
        }
        if let Some(schedule) = &self.schedule {
            facts = facts.child(named("Schedule", value(schedule.clone())));
        }
        let agent = row()
            .gap(6.0)
            .center_y()
            .shrink()
            .min_w(0.0)
            .children(harness_mark(self.state, &brain.harness))
            .child(value(run.agent.clone()).truncate().shrink().min_w(0.0));
        facts = facts.child(named("Agent", agent));
        if let Some(model) = self.model_label() {
            facts = facts.child(named("Model", value(model)));
        }
        if let Some(worker) = &detail.worker {
            facts = facts.child(named("Worker", value(worker.clone())));
        }
        let (name, at) = match run.attempts.first() {
            Some(first) => ("Started", &first.started_at),
            None => ("Opened", &run.opened_at),
        };
        facts = facts.child(named(name, value(day_time_label(at))));
        if !run.attempts.is_empty() {
            let name = if run.attempts.len() > 1 {
                "Total time"
            } else {
                "Time"
            };
            facts = facts.child(named(name, self.total_time_el()));
        }
        if has_usage(&detail.usage) {
            let tokens = row()
                .gap(4.0)
                .child(value(format_tokens(detail.usage.tokens)).font(theme.tabular_xs()))
                .children(cost_label(&detail.usage).map(|cost| {
                    small(cost, theme)
                        .font(theme.tabular_xs())
                        .color(theme.colors.text_muted)
                }));
            facts = facts.child(named("Tokens", tokens));
        }
        facts = facts.child(named("Run", self.copy_id_el()));

        col()
            .w_full()
            .gap(10.0)
            .children(
                state_sentence(detail, self.state)
                    .map(|sentence| small(sentence, theme).wrap().w_full()),
            )
            .child(facts)
    }

    fn total_time_el(&self) -> El {
        let theme = &self.state.theme;
        let duration = &self.detail.duration;
        let prefix = if duration.unmeasured > 0 {
            "at least "
        } else {
            ""
        };
        let time = match duration.running_since.as_deref() {
            Some(since) => {
                let key = format!("run-total-time-{}", self.detail.run.id);
                let now = self.state.deterministic_now_ms;
                let clock = &self.state.live_clocks;
                clock
                    .bind_elapsed(key, since, duration.ended_millis, prefix, now)
                    .el()
                    .align(Align::End)
            }
            None => {
                let ended = i64::try_from(duration.ended_millis).unwrap_or(i64::MAX);
                text(format!("{prefix}{}", elapsed_ms_label(ended)))
            }
        };
        time.font(theme.tabular_xs()).color(theme.colors.text)
    }

    fn copy_id_el(&self) -> El {
        let theme = &self.state.theme;
        let id = self.detail.run.id.clone();
        let control = match self.target {
            RunTarget::Page => "run-page-card-copy-id",
            RunTarget::Drawer => "run-drawer-card-copy-id",
        };
        let copied = self.state.just_copied(control);
        let says = if copied { "Copied" } else { "Copy run ID" };
        row()
            .key(control)
            .role("button")
            .label(says)
            .help(says)
            .gap(4.0)
            .center_y()
            .radius(theme.kit.radius.xs)
            .hover(theme.colors.hover_subtle)
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| s.copy_run_id(&id, control, tx))
            .child(
                text(short_prefix(&self.detail.run.id, 8))
                    .font(theme.kit.ty.mono)
                    .color(theme.colors.text),
            )
            .child(copy_icon(copied, theme))
    }
}

/// Shows that a press copies, or that one just did.
pub(crate) fn copy_icon(copied: bool, theme: &UsineTheme) -> El {
    let (glyph, ink) = if copied {
        (&icons::CHECK, theme.colors.run_succeeded)
    } else {
        (&icons::COPY, theme.colors.text_muted)
    };
    icon(glyph, 12.0).color(ink).a11y_hidden()
}

fn small(label: String, theme: &UsineTheme) -> El {
    text(label)
        .font(theme.kit.ty.small)
        .color(theme.colors.text)
}

fn fact(name: &'static str, value: El, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .gap(NAME_GAP)
        .items_start()
        .justify_between()
        .child(
            small(name.to_owned(), theme)
                .color(theme.colors.text_muted)
                .shrink_by(0.0),
        )
        .child(value.shrink().min_w(0.0))
}

pub(super) fn has_usage(usage: &RunUsageView) -> bool {
    usage.tokens > 0
}

/// The cost of the run, unless a pool that it used has no price.
pub(super) fn cost_label(usage: &RunUsageView) -> Option<String> {
    let used = usage.pools.iter().filter(|pool| pool.tokens > 0);
    let costs: Vec<f64> = used
        .map(|pool| pool.cost.as_ref().map(|cost| cost.usd))
        .collect::<Option<_>>()?;
    (!costs.is_empty()).then(|| format_cost(costs.iter().sum(), false))
}
