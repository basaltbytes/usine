use std::borrow::Cow;

use rune::{El, TextEdit, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, SegmentedControl, TextInput};
use serde_json::Value;
use usine_rune_core::api::types::{
    ConfigurationCapabilitiesView, StreamCapabilityView, StreamSettingField,
};
use usine_rune_core::flow::{FlowLoop, FlowStream};

use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::loops::drawer::facts::text_fact;
use crate::ui::loops::state::{edit_loop_field_and_check, trigger_loop_check};
use crate::ui::markdown::sanitize_key_segment;

fn descriptor<'a>(
    capabilities: &'a ConfigurationCapabilitiesView,
    stream: &FlowStream,
) -> Cow<'a, StreamCapabilityView> {
    let mut option = stream
        .capability(capabilities)
        .map(Cow::Borrowed)
        .unwrap_or_else(|| {
            Cow::Owned(StreamCapabilityView {
                name: stream.as_namespaced_wire().into(),
                labels: stream.is_item_stream(),
                subject: if stream.is_item_stream() {
                    "item"
                } else {
                    "none"
                }
                .into(),
                ..Default::default()
            })
        });
    if *stream == FlowStream::Schedule && option.setting_fields.is_empty() {
        option.to_mut().setting_fields = vec![
            StreamSettingField {
                key: "cron".into(),
                label: "Cron".into(),
                default: "0 9 * * *".into(),
            },
            StreamSettingField {
                key: "tz".into(),
                label: "Time zone".into(),
                default: "UTC".into(),
            },
        ];
    }
    option
}

fn switch(state: &mut AppState, id: &str, stream: FlowStream) {
    let Some((mut flow, _, _)) = state.loops_ui.effective_loop_pair(id) else {
        return;
    };
    if flow.stream == stream {
        return;
    }
    let to = descriptor(&state.capabilities, &stream);
    if stream != FlowStream::Pr && !to.loop_keys.iter().any(|k| k == "check") {
        flow.check = None;
    }
    if !to.labels {
        flow.label.clear();
        flow.without.clear();
        flow.labels = None;
    } else if stream == FlowStream::Pr
        && let Some(labels) = flow.labels.as_mut()
    {
        labels.on_green_pr = None;
    }
    if to.subject == "none" {
        flow.item = None;
        flow.backfill = None;
    }
    if flow.condition.is_none() && (to.condition == "required" || flow.label.is_empty()) {
        flow.condition = Some("true".into());
    }
    flow.stream = stream;
    flow.cron = None;
    flow.time_zone = None;
    if let Some((stored, parsed)) = state.loops_ui.stored_loops.get(id) {
        state.loops_ui.drafts.edit_loop_full(stored, parsed, flow);
        for field in &to.setting_fields {
            state.loops_ui.drafts.edit_loop_field(
                stored,
                parsed,
                &format!("trigger.{}", field.key),
                Some(field.default.clone()),
            );
        }
    }
    state.loops_ui.sync_drawer_buffers(id);
    state.loops_ui.save_summary = None;
    trigger_loop_check(state, id, None);
}

/// Returns the streams that a loop can run on, with their labels.
fn options(capabilities: &ConfigurationCapabilitiesView) -> Vec<(FlowStream, String)> {
    let mut options = vec![
        (FlowStream::Issue, "Issues".to_owned()),
        (FlowStream::Pr, "Pull requests".to_owned()),
        (FlowStream::Schedule, "Schedule".to_owned()),
    ];
    for option in &capabilities.streams {
        if let Some(stream @ FlowStream::Plugin(_)) = FlowStream::from_wire(&option.name) {
            options.push((
                stream,
                if option.label.is_empty() {
                    option.name.clone()
                } else {
                    option.label.clone()
                },
            ));
        }
    }
    options
}

/// Returns whether each run of a loop on `stream` works on an item.
pub(in crate::ui::loops::drawer) fn takes_items(state: &AppState, stream: &FlowStream) -> bool {
    stream.is_item_stream() || descriptor(&state.capabilities, stream).subject == "item"
}

/// Renders the loop's stream and its settings as facts, and returns whether the stream has labels.
pub(in crate::ui::loops::drawer) fn facts(
    state: &AppState,
    flow: &FlowLoop,
    theme: &UsineTheme,
) -> (El, bool) {
    let current = descriptor(&state.capabilities, &flow.stream);
    let label = options(&state.capabilities)
        .into_iter()
        .find(|(stream, _)| *stream == flow.stream)
        .map_or_else(|| flow.stream.as_wire().to_owned(), |(_, label)| label);
    let mut facts = col().w_full().child(text_fact("Runs on", label, theme));
    for field in &current.setting_fields {
        facts = facts.child(text_fact(&field.label, setting_text(flow, field), theme));
    }
    if current.subject == "item" {
        let backfill = match flow.backfill {
            None => "Default",
            Some(true) => "On",
            Some(false) => "Off",
        };
        facts = facts.child(text_fact("Backfill", backfill, theme));
    }
    (facts, current.labels)
}

pub(super) fn controls(state: &AppState, flow: &FlowLoop, theme: &UsineTheme) -> (El, bool) {
    let current = descriptor(&state.capabilities, &flow.stream);
    let mut buttons = row().w_full().gap(4.0).flex_wrap();
    for (stream, label) in options(&state.capabilities) {
        let id = flow.id.clone();
        let key = sanitize_key_segment(stream.as_wire());
        buttons = buttons.child(
            Button::new(label)
                .variant(if flow.stream == stream {
                    ButtonVariant::Contrast
                } else {
                    ButtonVariant::Outline
                })
                .control_size(ControlSize::Small)
                .on_press(move |s| switch(s, &id, stream.clone()))
                .build(&theme.kit)
                .key(format!("drawer-stream-{key}")),
        );
    }
    let mut body = col().w_full().gap(8.0).child(buttons);
    for field in &current.setting_fields {
        body = body.child(setting(state, flow, field, theme));
    }
    if current.subject == "item" {
        let id = flow.id.clone();
        let index = match flow.backfill {
            None => 0,
            Some(true) => 1,
            Some(false) => 2,
        };
        body = body
            .child(text("Backfill").font(theme.kit.ty.small_medium))
            .child(
                SegmentedControl::new(&["Default", "On", "Off"], Some(index))
                    .label("Backfill")
                    .width(None)
                    .on_pick(move |s, i, _| {
                        edit_loop_field_and_check(
                            s,
                            &id,
                            "trigger.backfill",
                            (i != 0).then_some(Value::Bool(i == 1)),
                        )
                    })
                    .build(&theme.segmented_kit())
                    .key("drawer-backfill"),
            );
    }
    (body, current.labels)
}

/// Returns the loop's value of a stream setting, or the setting's default.
fn setting_text(flow: &FlowLoop, field: &StreamSettingField) -> String {
    let trigger = &flow.raw["trigger"];
    let value = trigger
        .get(&field.key)
        .or_else(|| trigger["settings"].get(&field.key))
        .unwrap_or(&field.default);
    value
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| value.to_string())
}

fn setting(
    state: &AppState,
    flow: &FlowLoop,
    field: &StreamSettingField,
    theme: &UsineTheme,
) -> El {
    let key = field.key.clone();
    let initial = setting_text(flow, field);
    let edit = state
        .loops_ui
        .trigger_inputs
        .get(&key)
        .cloned()
        .unwrap_or_else(|| TextEdit::new(initial.clone()));
    let edit_key = key.clone();
    let id = flow.id.clone();
    let numeric = field.default.is_number();
    col()
        .w_full()
        .gap(4.0)
        .child(text(field.label.clone()).font(theme.kit.ty.small_medium))
        .child(
            TextInput::new(&edit)
                .width(None)
                .label(field.label.clone())
                .on_edit(move |s: &mut AppState| {
                    s.loops_ui
                        .trigger_inputs
                        .entry(edit_key.clone())
                        .or_insert_with(|| TextEdit::new(initial.clone()))
                })
                .on_change(move |s: &mut AppState, _| {
                    let raw = &s.loops_ui.trigger_inputs[&key].text;
                    let value = if numeric {
                        raw.parse()
                            .map(Value::Number)
                            .unwrap_or_else(|_| Value::String(raw.clone()))
                    } else {
                        Value::String(raw.clone())
                    };
                    edit_loop_field_and_check(s, &id, &format!("trigger.{key}"), Some(value));
                })
                .build(&theme.kit)
                .key(format!(
                    "drawer-trigger-{}",
                    sanitize_key_segment(&field.key)
                )),
        )
}
