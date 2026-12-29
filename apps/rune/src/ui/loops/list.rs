//! Project Loops List view: scan all loops (including schedule and quarantined loops), pause or
//! resume, and jump straight into the Flow canvas or LoopDrawer editor.

use rune::{El, ScrollSpec, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, ScrollBar};
use usine_rune_core::api::types::{LoopFileView, QuarantinedLoopView};
use usine_rune_core::flow::{FlowStream, project_loops, project_quarantined, short_name};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    Callout, Pill, described_label_chip, empty_state, keep_scroll, label_pill, mono_chip,
    standard_card, status_badge, tone_pill,
};
use crate::ui::loops::nodes::{stream_icon, stream_short_label};
use crate::ui::loops::state::{LoopsViewMode, open_loop_drawer, open_new_loop_modal};

pub fn view(state: &AppState, project_id: &str, theme: &UsineTheme) -> El {
    let config = state.configuration.as_ref();
    let loops: Vec<&LoopFileView> = config
        .map(|cfg| project_loops(cfg, project_id))
        .unwrap_or_default();
    let quarantined: Vec<&QuarantinedLoopView> = config
        .map(|cfg| project_quarantined(cfg, project_id))
        .unwrap_or_default();

    let mut content = col()
        .w_full()
        .px(theme.layout.page_pad_x)
        .py(theme.layout.page_pad_y)
        .gap(20.0);

    if loops.is_empty() && quarantined.is_empty() {
        content = content.child(empty_state(
            &icons::LOOPS,
            "No loops in this project",
            "New loops start paused.",
            super::can_create_loop(state, project_id).then(|| {
                Button::new("New loop")
                    .icon(&icons::PLUS)
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Regular)
                    .on_press(|s: &mut AppState| open_new_loop_modal(s))
                    .build(&theme.kit)
                    .key("loops-list-empty-new")
            }),
            theme,
        ));
    } else {
        for lp in &loops {
            content = content.child(loop_list_row(state, project_id, lp, theme));
        }
    }

    if !quarantined.is_empty() {
        let mut q_section = col().w_full().gap(12.0).pt(8.0).child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    text("Not loaded")
                        .font(theme.heading_lg())
                        .color(theme.colors.text),
                )
                .child(
                    text("No runs until the file loads.")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted),
                ),
        );
        for q in quarantined {
            q_section = q_section.child(quarantined_card(q, theme));
        }
        content = content.child(q_section);
    }

    keep_scroll(
        col()
            .key("loops-list-view")
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(content),
        "loops-list-view",
        state,
    )
    .scroll_bar_styled(theme.scroll_bar())
}

fn loop_list_row(state: &AppState, project_id: &str, lp: &LoopFileView, theme: &UsineTheme) -> El {
    let stream = FlowStream::from_wire(&lp.stream).unwrap_or(FlowStream::Issue);
    let paused = lp.paused;
    let state_key = if paused { "paused" } else { "live" };
    let project_labels = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.projects.iter().find(|p| p.id == project_id))
        .map(|p| p.labels.as_slice())
        .unwrap_or(&[]);

    let agent_summary = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.agents.iter().find(|a| a.name == lp.agent));

    let name_for_flow = lp.name.clone();
    let name_for_edit = lp.name.clone();
    let is_item_stream = stream.is_item_stream();

    let mut triggers = row().w_full().gap(6.0).center_y().flex_wrap();
    for label in &lp.label {
        let metadata = project_labels
            .iter()
            .find(|l| l.name.eq_ignore_ascii_case(label));
        triggers = triggers.child(described_label_chip(
            label,
            metadata.and_then(|l| l.color.as_deref()),
            metadata.and_then(|l| l.description.as_deref()),
            theme,
        ));
    }
    for skip in &lp.without {
        triggers = triggers.child(
            label_pill(&format!("− {skip}"), None)
                .outline()
                .ink(theme.colors.text_muted)
                .build(theme),
        );
    }
    if let Some(cond) = &lp.condition {
        triggers = triggers.child(mono_chip(cond.clone(), theme).help(cond.clone()));
    }
    if let Some(cron) = lp.effective_cron() {
        let tz = lp.effective_time_zone().unwrap_or("UTC");
        triggers = triggers.child(
            Pill::code(format!("{cron} ({tz})"))
                .ink(theme.colors.info)
                .build(theme),
        );
    }

    let mut actions = row().gap(6.0).center_y().shrink_by(0.0).flex_wrap();
    actions = actions.child(
        super::pause_resume_button(&lp.name, paused, lp.can.as_ref(), theme)
            .key(format!("list-loop-toggle-{}", lp.name)),
    );

    if is_item_stream {
        actions = actions.child(
            Button::new("Open in Flow")
                .icon(&icons::LOOPS)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    s.loops_ui.view_mode = LoopsViewMode::Flow;
                    s.loops_ui.selected =
                        Some(usine_rune_core::flow::Focus::Loop(name_for_flow.clone()));
                })
                .build(&theme.kit)
                .key(format!("list-loop-flow-{}", lp.name)),
        );
    }

    let (open_label, open_icon) = if state.loops_ui.can_edit() {
        ("Edit", &icons::EDIT)
    } else {
        ("View", &icons::EYE)
    };
    actions = actions.child(
        Button::new(open_label)
            .icon(open_icon)
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut AppState| {
                s.loops_ui.view_mode = LoopsViewMode::Flow;
                open_loop_drawer(s, &name_for_edit);
            })
            .build(&theme.kit)
            .key(format!("list-loop-edit-{}", lp.name)),
    );

    // Essential mode: agent name and brain are plain text — never links to hidden Agent pages.
    let mut meta_row = row()
        .w_full()
        .gap(12.0)
        .center_y()
        .flex_wrap()
        .child(
            row()
                .gap(4.0)
                .center_y()
                .child(icon(stream_icon(&stream), 12.0).color(theme.colors.accent))
                .child(
                    text(stream_short_label(&stream))
                        .font(theme.mono_sm())
                        .color(theme.ink(theme.colors.accent)),
                ),
        )
        .child(
            text(format!("Agent: {}", lp.agent))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
    if let Some(agent) = agent_summary {
        meta_row = meta_row.child(
            text(format!("{} · {}", agent.harness, agent.model))
                .font(theme.mono_sm())
                .color(theme.detail_ink),
        );
    }
    meta_row = meta_row
        .child(
            text(format!("Max cycles: {}", lp.max_cycles))
                .font(theme.kit.ty.small)
                .color(theme.detail_ink),
        )
        .child(
            text(format!("Permissions: {}", lp.permissions))
                .font(theme.kit.ty.small)
                .color(theme.detail_ink),
        );

    standard_card(theme)
        .key(format!("list-loop-card-{}", lp.name))
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .flex_wrap()
                .gap(12.0)
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .grow(1.0)
                        .shrink()
                        .min_w(140.0)
                        .child(
                            text(lp.short_name().to_owned())
                                .font(theme.kit.ty.mono)
                                .color(theme.colors.text)
                                .truncate()
                                .shrink()
                                .min_w(0.0)
                                .help(lp.name.clone()),
                        )
                        .child(status_badge(state_key, None, theme).shrink_by(0.0)),
                )
                .child(actions),
        )
        .child(meta_row)
        .child(triggers)
}

fn quarantined_card(q: &QuarantinedLoopView, theme: &UsineTheme) -> El {
    let name = q.name.clone();
    Callout::danger()
        .child(
            row()
                .w_full()
                .gap(12.0)
                .center_y()
                .justify_between()
                .child(
                    text(short_name(&q.name).to_owned())
                        .font(theme.kit.ty.mono)
                        .color(theme.colors.text)
                        .truncate()
                        .shrink()
                        .min_w(0.0)
                        .help(q.name.clone()),
                )
                .child(tone_pill("Not loaded", theme.colors.run_failed, theme)),
        )
        .child(
            Button::new("Open loop")
                .variant(ButtonVariant::Outline)
                .on_press(move |s: &mut AppState| super::source::open(s, &name))
                .build(&theme.kit)
                .key(format!(
                    "open-quarantined-{}",
                    crate::ui::markdown::sanitize_key_segment(&q.name)
                )),
        )
        .child(
            text(q.error.display_message().to_owned())
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.run_failed))
                .wrap_anywhere(),
        )
        .build(&theme.kit)
        .key(format!("list-quarantined-{}", q.name))
}
