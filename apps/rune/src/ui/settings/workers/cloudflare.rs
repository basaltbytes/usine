//! Cloudflare sandbox worker form cards and LLM provider env-var editor.

use rune::{Cursor, El, TextEdit, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, TextInput};
use serde_json::{Value, json};

use super::form_fields::nested_text_field;
use super::helpers::{CLOUDFLARE_INSTANCE_TYPES, dynamic_api_key_providers};
use super::serialize::{ensure_worker_object, get_path_str};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    choice_pills, field_block, field_problem, settings_card, status_pill,
};

fn cloudflare_llm_providers_editor(state: &AppState, worker_name: &str, theme: &UsineTheme) -> El {
    let ed = &state.entity_editor;
    let busy = ed.saving;
    let safe_w = sanitize_key_segment(worker_name);

    let existing: Vec<(String, String)> = ed
        .form_value
        .get("llm_providers")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let p = item.get("provider").and_then(Value::as_str)?;
                    let e = item.get("api_key_env").and_then(Value::as_str)?;
                    Some((p.to_owned(), e.to_owned()))
                })
                .collect()
        })
        .unwrap_or_default();

    let mut rows = col().w_full().gap(8.0);
    if existing.is_empty() {
        rows = rows.child(
            text("No LLM provider environment variables configured yet.")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0),
        );
    } else {
        for (idx, (prov_id, env_var)) in existing.iter().enumerate() {
            let w_rm = worker_name.to_owned();
            rows = rows.child(
                row()
                    .key(format!("worker-cf-prov-{safe_w}-{idx}"))
                    .w_full()
                    .px(10.0)
                    .py(7.0)
                    .gap(10.0)
                    .center_y()
                    .radius(theme.kit.radius.sm)
                    .fill(theme.colors.surface0.alpha(0.32))
                    .border(1.0, theme.colors.border_subtle)
                    .child(status_pill(prov_id, theme.colors.mauve, theme))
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
                            .label(format!("Remove {prov_id}"))
                            .variant(IconButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .disabled(busy)
                            .on_press(move |s: &mut AppState| {
                                let obj = ensure_worker_object(s, &w_rm);
                                if let Some(arr) =
                                    obj.get_mut("llm_providers").and_then(Value::as_array_mut)
                                    && idx < arr.len()
                                {
                                    arr.remove(idx);
                                }
                                s.entity_editor.changed();
                            })
                            .build(&theme.kit)
                            .key(format!("worker-cf-prov-rm-{safe_w}-{idx}")),
                    ),
            );
        }
    }

    let suggested = dynamic_api_key_providers(state);
    let pid_key = "worker.cf.new_provider".to_owned();
    let env_key = "worker.cf.new_env".to_owned();
    let pid_edit = ed.form_input(&pid_key);
    let env_edit = ed.form_input(&env_key);

    if !suggested.is_empty() {
        let mut chips = row().w_full().gap(6.0).flex_wrap().center_y().child(
            text("Detected providers:")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0),
        );
        for (idx, (id, label)) in suggested.into_iter().enumerate() {
            let pid_k = pid_key.clone();
            let chosen = id.clone();
            chips = chips.child(
                row()
                    .key(format!("worker-cf-prov-sug-{safe_w}-{idx}"))
                    .role("button")
                    .label(format!("Select provider {label}"))
                    .h(22.0)
                    .px(8.0)
                    .center_y()
                    .radius(999.0)
                    .fill(theme.colors.surface0.alpha(0.55))
                    .border(1.0, theme.colors.border_subtle)
                    .cursor(Cursor::Pointer)
                    .focusable(true)
                    .hover_fill(theme.colors.mauve.alpha(0.16))
                    .on_press(move |s: &mut AppState| {
                        s.entity_editor
                            .form_inputs
                            .insert(pid_k.clone(), TextEdit::new(chosen.clone()));
                    })
                    .child(
                        text(format!("{label} ({id})"))
                            .font(theme.mono_sm())
                            .color(theme.colors.subtext1),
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
                        .key(format!("worker-cf-prov-pid-{safe_w}")),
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
                        .key(format!("worker-cf-prov-env-{safe_w}")),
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
                        let list = obj
                            .entry("llm_providers".to_owned())
                            .or_insert_with(|| Value::Array(Vec::new()));
                        if let Some(arr) = list.as_array_mut() {
                            if let Some(item) = arr.iter_mut().find(|item| item["provider"] == pid)
                            {
                                item["api_key_env"] = Value::String(env);
                            } else {
                                arr.push(json!({ "provider": pid, "api_key_env": env }));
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
                    .key(format!("worker-cf-prov-add-{safe_w}")),
            ),
    );

    settings_card(
        "LLM provider env vars",
        Some(
            "Map provider IDs to orchestrator environment variables injected by the Cloudflare Worker.",
        ),
        None,
        field_block(
            "Configured providers",
            Some("Keys stay outside the attempt sandbox. Enter env var names only."),
            field_problem(state, "llm_providers"),
            rows,
            theme,
        ),
        theme,
    )
}

pub(super) fn cloudflare_cards(
    state: &AppState,
    worker_name: &str,
    theme: &UsineTheme,
) -> (El, El) {
    let ed = &state.entity_editor;
    let busy = ed.saving;
    let safe_w = sanitize_key_segment(worker_name);

    let current_itype = get_path_str(&ed.form_value, &["instance_type"]);
    let itype_opts: Vec<(String, String)> = CLOUDFLARE_INSTANCE_TYPES
        .iter()
        .map(|&t| (t.to_owned(), t.to_owned()))
        .collect();
    let w_it = worker_name.to_owned();
    let itype_pills = choice_pills(
        &format!("worker-cf-instance-type-{safe_w}"),
        &itype_opts,
        if current_itype.is_empty() {
            "standard-4"
        } else {
            current_itype.as_str()
        },
        busy,
        move |s: &mut AppState, val: String| {
            let obj = ensure_worker_object(s, &w_it);
            obj.insert("instance_type".to_owned(), Value::String(val));
            s.entity_editor.changed();
        },
        theme,
    );

    let cf_card = settings_card(
        "Cloudflare sandbox",
        Some("Configure the deployed Cloudflare Worker endpoint, Cloudflare Access credentials, and container image."),
        None,
        col()
            .w_full()
            .gap(12.0)
            .child(nested_text_field(
                state,
                worker_name,
                &["worker_url"],
                "worker_url",
                "Worker URL",
                "https://my-worker.workers.dev",
                Some("HTTPS origin only, without a path or query string."),
                false,
                false,
                theme,
            ))
            .child(nested_text_field(
                state,
                worker_name,
                &["access_client_id_env"],
                "access_client_id_env",
                "Access client ID env var",
                "CF_ACCESS_CLIENT_ID",
                Some("Orchestrator environment variable containing the Cloudflare Access client ID."),
                false,
                false,
                theme,
            ))
            .child(nested_text_field(
                state,
                worker_name,
                &["access_client_secret_env"],
                "access_client_secret_env",
                "Access client secret env var",
                "CF_ACCESS_CLIENT_SECRET",
                Some("Orchestrator environment variable containing the Cloudflare Access client secret."),
                false,
                false,
                theme,
            ))
            .child(nested_text_field(
                state,
                worker_name,
                &["image"],
                "image",
                "Image",
                "worker_image",
                Some("Image name declared in the deployed Worker's containers[].images."),
                false,
                false,
                theme,
            ))
            .child(field_block(
                "Instance type",
                None,
                field_problem(state, "instance_type"),
                itype_pills,
                theme,
            )),
        theme,
    );

    let llm_card = cloudflare_llm_providers_editor(state, worker_name, theme);
    (cf_card, llm_card)
}
