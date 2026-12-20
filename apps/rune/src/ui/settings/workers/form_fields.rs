//! Shared worker form field controls: nested text field, provisioner API keys editor, and timings.

use rune::{Cursor, El, TextEdit, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, TextInput};
use serde_json::{Map, Value, json};

use super::helpers::dynamic_api_key_providers;
use super::serialize::{
    ensure_worker_object, get_path, get_path_str, invalid_numeric_message, set_nested_value,
};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{field_block, field_problem, status_pill};

#[allow(clippy::too_many_arguments)]
pub(super) fn nested_text_field(
    state: &AppState,
    worker_name: &str,
    path: &'static [&'static str],
    problem_path: &str,
    label: &str,
    placeholder: &str,
    hint: Option<&str>,
    as_number: bool,
    as_float: bool,
    theme: &UsineTheme,
) -> El {
    let ed = &state.entity_editor;
    let busy = ed.saving;
    let joined = path.join(".");
    let input_key = format!("worker.{joined}");
    let current = get_path_str(&ed.form_value, path);
    let edit = ed
        .form_inputs
        .get(&input_key)
        .cloned()
        .unwrap_or_else(|| TextEdit::new(current.clone()));

    let key_edit = input_key.clone();
    let key_change = input_key.clone();
    let w_name = worker_name.to_owned();

    let inline_err = invalid_numeric_message(&edit.text, as_number, as_float);
    let active_err = field_problem(state, problem_path).or(inline_err);

    let input = TextInput::new(&edit)
        .placeholder(placeholder.to_owned())
        .width(None)
        .invalid(active_err.is_some())
        .read_only(busy)
        .on_edit(move |s: &mut AppState| {
            let cur = get_path_str(&s.entity_editor.form_value, path);
            s.entity_editor
                .form_inputs
                .entry(key_edit.clone())
                .or_insert_with(|| TextEdit::new(cur))
        })
        .on_change(move |s: &mut AppState, _| {
            let raw = s.entity_editor.form_input(&key_change).text.clone();
            let trimmed = raw.trim();
            let next_val = if trimmed.is_empty() {
                None
            } else if as_float {
                trimmed
                    .parse::<f64>()
                    .ok()
                    .filter(|f| f.is_finite())
                    .map(|f| json!(f))
                    .or_else(|| Some(Value::String(trimmed.to_owned())))
            } else if as_number {
                trimmed
                    .parse::<u64>()
                    .ok()
                    .map(|n| json!(n))
                    .or_else(|| Some(Value::String(trimmed.to_owned())))
            } else {
                Some(Value::String(raw))
            };
            let obj = ensure_worker_object(s, &w_name);
            set_nested_value(obj, path, next_val);
            s.entity_editor.changed();
        })
        .build(&theme.kit)
        .key(format!(
            "worker-field-{}-{}",
            sanitize_key_segment(worker_name),
            sanitize_key_segment(&joined)
        ));

    field_block(label, hint, active_err, input, theme)
}

pub(super) fn provisioner_api_keys_editor(
    state: &AppState,
    worker_name: &str,
    theme: &UsineTheme,
) -> El {
    let ed = &state.entity_editor;
    let busy = ed.saving;
    let safe_w = sanitize_key_segment(worker_name);

    let existing: Vec<(String, String)> = get_path(&ed.form_value, &["provisioner", "api_keys"])
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect()
        })
        .unwrap_or_default();

    let mut rows = col().w_full().gap(8.0);
    for (idx, (prov_id, env_var)) in existing.iter().enumerate() {
        let rm_key = prov_id.clone();
        let w_rm = worker_name.to_owned();
        rows = rows.child(
            row()
                .key(format!("worker-prov-apikey-{safe_w}-{idx}"))
                .w_full()
                .px(10.0)
                .py(7.0)
                .gap(10.0)
                .center_y()
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.surface.alpha(0.32))
                .border(1.0, theme.colors.border_subtle)
                .child(status_pill(prov_id, theme.colors.accent, theme))
                .child(
                    text(env_var.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .truncate(),
                )
                .child(
                    IconButton::new(&icons::CLOSE)
                        .label(format!("Remove {prov_id} API key"))
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .disabled(busy)
                        .on_press(move |s: &mut AppState| {
                            let obj = ensure_worker_object(s, &w_rm);
                            if let Some(map) = obj
                                .get_mut("provisioner")
                                .and_then(Value::as_object_mut)
                                .and_then(|p| p.get_mut("api_keys"))
                                .and_then(Value::as_object_mut)
                            {
                                map.remove(&rm_key);
                            }
                            s.entity_editor.changed();
                        })
                        .build(&theme.kit)
                        .key(format!("worker-prov-apikey-rm-{safe_w}-{idx}")),
                ),
        );
    }

    // Dynamic provider ID suggestions from `state.providers`
    let suggested = dynamic_api_key_providers(state);
    let pid_key = "worker.prov.new_apikey_provider".to_owned();
    let env_key = "worker.prov.new_apikey_env".to_owned();
    let pid_edit = ed.form_input(&pid_key);
    let env_edit = ed.form_input(&env_key);

    if !suggested.is_empty() {
        let mut chips = row().w_full().gap(6.0).flex_wrap().center_y().child(
            text("Detected providers:")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_faint),
        );
        for (idx, (id, label)) in suggested.into_iter().enumerate() {
            let pid_k = pid_key.clone();
            let chosen = id.clone();
            chips = chips.child(
                row()
                    .key(format!("worker-prov-apikey-sug-{safe_w}-{idx}"))
                    .role("button")
                    .label(format!("Select provider {label}"))
                    .h(22.0)
                    .px(8.0)
                    .center_y()
                    .radius(999.0)
                    .fill(theme.colors.surface.alpha(0.55))
                    .border(1.0, theme.colors.border_subtle)
                    .cursor(Cursor::Pointer)
                    .focusable(true)
                    .hover_fill(theme.colors.accent.alpha(0.16))
                    .on_press(move |s: &mut AppState| {
                        s.entity_editor
                            .form_inputs
                            .insert(pid_k.clone(), TextEdit::new(chosen.clone()));
                    })
                    .child(
                        text(format!("{label} ({id})"))
                            .font(theme.mono_sm())
                            .color(theme.colors.text_secondary),
                    ),
            );
        }
        rows = rows.child(chips);
    }

    let pid_k_edit = pid_key.clone();
    let env_k_edit = env_key.clone();
    let pid_k_add = pid_key.clone();
    let env_k_add = env_key.clone();
    let w_add = worker_name.to_owned();
    let can_add = !busy && !pid_edit.text.trim().is_empty() && !env_edit.text.trim().is_empty();

    rows = rows.child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .flex_wrap()
            .child(
                col().grow(1.0).shrink().min_w(140.0).child(
                    TextInput::new(&pid_edit)
                        .placeholder("Provider ID")
                        .width(None)
                        .read_only(busy)
                        .on_edit(move |s: &mut AppState| {
                            s.entity_editor.form_input_mut(pid_k_edit.clone())
                        })
                        .build(&theme.kit)
                        .key(format!("worker-prov-apikey-pid-{safe_w}")),
                ),
            )
            .child(
                col().grow(1.2).shrink().min_w(160.0).child(
                    TextInput::new(&env_edit)
                        .placeholder("ENV_VAR_NAME")
                        .width(None)
                        .read_only(busy)
                        .on_edit(move |s: &mut AppState| {
                            s.entity_editor.form_input_mut(env_k_edit.clone())
                        })
                        .build(&theme.kit)
                        .key(format!("worker-prov-apikey-env-{safe_w}")),
                ),
            )
            .child(
                Button::new("Add")
                    .icon(&icons::PLUS)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .disabled(!can_add)
                    .on_press(move |s: &mut AppState| {
                        let pid = s
                            .entity_editor
                            .form_input(&pid_k_add)
                            .text
                            .trim()
                            .to_owned();
                        let env = s
                            .entity_editor
                            .form_input(&env_k_add)
                            .text
                            .trim()
                            .to_owned();
                        if pid.is_empty() || env.is_empty() {
                            return;
                        }
                        let obj = ensure_worker_object(s, &w_add);
                        let prov = obj
                            .entry("provisioner".to_owned())
                            .or_insert_with(|| Value::Object(Map::new()));
                        if let Some(pmap) = prov.as_object_mut() {
                            let keys = pmap
                                .entry("api_keys".to_owned())
                                .or_insert_with(|| Value::Object(Map::new()));
                            if let Some(kmap) = keys.as_object_mut() {
                                kmap.insert(pid, Value::String(env));
                            }
                        }
                        s.entity_editor
                            .form_inputs
                            .insert(pid_k_add.clone(), TextEdit::default());
                        s.entity_editor
                            .form_inputs
                            .insert(env_k_add.clone(), TextEdit::default());
                        s.entity_editor.changed();
                    })
                    .build(&theme.kit)
                    .key(format!("worker-prov-apikey-add-{safe_w}")),
            ),
    );

    field_block(
        "Provider API key variables (optional)",
        Some("Enter orchestrator environment variable names only — secret values stay in .env."),
        field_problem(state, "provisioner.api_keys"),
        rows,
        theme,
    )
}

pub(super) fn provisioner_timings_section(
    state: &AppState,
    worker_name: &str,
    theme: &UsineTheme,
) -> El {
    col()
        .w_full()
        .gap(10.0)
        .child(
            text("Provisioner timings (optional, seconds)")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_secondary),
        )
        .child(
            row()
                .w_full()
                .gap(12.0)
                .flex_wrap()
                .child(col().grow(1.0).min_w(180.0).child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "timings", "ssh_wait"],
                    "provisioner.timings.ssh_wait",
                    "SSH wait (s)",
                    "600",
                    None,
                    true,
                    false,
                    theme,
                )))
                .child(col().grow(1.0).min_w(180.0).child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "timings", "machine_check_interval"],
                    "provisioner.timings.machine_check_interval",
                    "Machine check interval (s)",
                    "86400",
                    None,
                    true,
                    false,
                    theme,
                ))),
        )
        .child(
            row()
                .w_full()
                .gap(12.0)
                .flex_wrap()
                .child(col().grow(1.0).min_w(180.0).child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "timings", "creation_backoff_min"],
                    "provisioner.timings.creation_backoff_min",
                    "Min backoff (s)",
                    "30",
                    None,
                    true,
                    false,
                    theme,
                )))
                .child(col().grow(1.0).min_w(180.0).child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "timings", "creation_backoff_max"],
                    "provisioner.timings.creation_backoff_max",
                    "Max backoff (s)",
                    "600",
                    None,
                    true,
                    false,
                    theme,
                ))),
        )
}
