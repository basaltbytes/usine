//! Structured instance settings form: orchestrator limits, interface/upgrade policy,
//! supervisor brain, and OpenTelemetry tracing.

use rune::{El, TextEdit, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextArea, TextInput};
use serde_json::{Map, Value, json};
use usine_rune_core::api::types::ConfigurationCapabilitiesView;

use super::serialize::{string_field_from_value, value_at};
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    choice_pills, field_block, field_divider, field_problem, field_row, settings_card,
    toggle_switch,
};

fn ensure_root_object(state: &mut AppState) -> &mut Map<String, Value> {
    if !state.entity_editor.form_value.is_object() {
        state.entity_editor.form_value = json!({ "version": 2, "settings": {} });
    }
    match state.entity_editor.form_value.as_object_mut() {
        Some(obj) => obj,
        None => unreachable!("form_value was just initialized as an object"),
    }
}

fn ensure_nested_object<'a>(
    parent: &'a mut Map<String, Value>,
    key: &str,
) -> &'a mut Map<String, Value> {
    let entry = parent
        .entry(key.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if !entry.is_object() {
        *entry = Value::Object(Map::new());
    }
    match entry.as_object_mut() {
        Some(obj) => obj,
        None => unreachable!("nested entry was just initialized as an object"),
    }
}

fn form_text_edit(state: &AppState, input_key: &str, path: &[&str]) -> (TextEdit, String) {
    let fallback = string_field_from_value(&state.entity_editor.form_value, path);
    let edit = state
        .entity_editor
        .form_inputs
        .get(input_key)
        .cloned()
        .unwrap_or_else(|| TextEdit::new(fallback.clone()));
    (edit, fallback)
}

#[allow(clippy::too_many_arguments)]
fn settings_text_field(
    state: &AppState,
    input_key: &str,
    path: &[&str],
    label: &str,
    placeholder: &str,
    hint: Option<&str>,
    disabled: bool,
    theme: &UsineTheme,
) -> El {
    let (edit, fallback) = form_text_edit(state, input_key, path);
    let problem = field_problem(state, input_key);
    let key_edit = input_key.to_owned();
    let seed = fallback;
    let safe_key = sanitize_key_segment(input_key);

    let input = TextInput::new(&edit)
        .label(label)
        .placeholder(placeholder.to_owned())
        .width(None)
        .invalid(problem.is_some())
        .read_only(disabled)
        .on_edit(move |s: &mut AppState| {
            s.entity_editor
                .form_inputs
                .entry(key_edit.clone())
                .or_insert_with(|| TextEdit::new(seed.clone()))
        })
        .on_change(|s: &mut AppState, _| {
            s.entity_editor.changed();
        })
        .build(&theme.kit)
        .key(format!("instance-field-{safe_key}"));

    field_block(label, hint, problem, input, theme)
}

/// Builds dynamic `(id, label)` choices for the Supervisor harness selector strictly from
/// `capabilities.supervisor_harnesses` and `capabilities.harness_details`.
pub(crate) fn supervisor_harness_options(
    capabilities: &ConfigurationCapabilitiesView,
    current: &str,
) -> Vec<(String, String)> {
    let mut options: Vec<(String, String)> = Vec::new();
    for id in &capabilities.supervisor_harnesses {
        let label = capabilities
            .harness(id)
            .map(|h| h.label.clone())
            .filter(|l| !l.trim().is_empty())
            .unwrap_or_else(|| id.clone());
        options.push((id.clone(), label));
    }
    let trimmed = current.trim();
    if !trimmed.is_empty() && !options.iter().any(|(id, _)| id == trimmed) {
        let label = capabilities
            .harness(trimmed)
            .map(|h| h.label.clone())
            .filter(|l| !l.trim().is_empty())
            .unwrap_or_else(|| trimmed.to_owned());
        options.push((trimmed.to_owned(), label));
    }
    options
}

fn capitalize_word(value: &str) -> String {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

/// Builds dynamic `(id, label)` choices for Supervisor reasoning effort from `capabilities.efforts`.
pub(crate) fn effort_options(
    capabilities: &ConfigurationCapabilitiesView,
    current: &str,
) -> Vec<(String, String)> {
    let mut options: Vec<(String, String)> = capabilities
        .efforts
        .iter()
        .map(|effort| (effort.clone(), capitalize_word(effort)))
        .collect();
    if options.is_empty() {
        for fallback in ["low", "medium", "high"] {
            options.push((fallback.to_owned(), capitalize_word(fallback)));
        }
    }
    let trimmed = current.trim();
    if !trimmed.is_empty() && !options.iter().any(|(id, _)| id == trimmed) {
        options.push((trimmed.to_owned(), capitalize_word(trimmed)));
    }
    options
}

pub(super) fn settings_form_body(state: &AppState, theme: &UsineTheme) -> El {
    let disabled = state.entity_editor.saving || !state.is_admin();
    let val = &state.entity_editor.form_value;

    // 1. Orchestrator & Limits
    let allow_credits =
        value_at(val, &["settings", "allow_usage_credits"]).and_then(Value::as_bool) == Some(true);

    let limits_body = col()
        .w_full()
        .gap(14.0)
        .child(
            row()
                .w_full()
                .gap(14.0)
                .flex_wrap()
                .child(col().grow(1.0).shrink().min_w(240.0).child(
                    settings_text_field(
                        state,
                        "settings.ci_poll_interval",
                        &["settings", "ci_poll_interval"],
                        "CI poll interval (seconds)",
                        "60",
                        Some("Seconds between CI status checks for pull requests waiting on checks."),
                        disabled,
                        theme,
                    ),
                ))
                .child(col().grow(1.0).shrink().min_w(240.0).child(
                    settings_text_field(
                        state,
                        "settings.max_children",
                        &["settings", "max_children"],
                        "Max children",
                        "4",
                        Some("Maximum child sessions allowed per attempt."),
                        disabled,
                        theme,
                    ),
                )),
        )
        .child(
            row()
                .w_full()
                .gap(14.0)
                .flex_wrap()
                .child(col().grow(1.0).shrink().min_w(240.0).child(
                    settings_text_field(
                        state,
                        "settings.max_attempt_minutes",
                        &["settings", "max_attempt_minutes"],
                        "Max attempt minutes",
                        "No limit",
                        Some("Wall-clock limit per attempt. Leave blank for no ceiling."),
                        disabled,
                        theme,
                    ),
                ))
                .child(col().grow(1.0).shrink().min_w(240.0).child(
                    settings_text_field(
                        state,
                        "settings.max_attempt_tokens",
                        &["settings", "max_attempt_tokens"],
                        "Max attempt tokens",
                        "No limit",
                        Some("Combined token ceiling across an attempt's sessions."),
                        disabled,
                        theme,
                    ),
                )),
        )
        .child(
            row()
                .w_full()
                .gap(14.0)
                .flex_wrap()
                .child(col().grow(1.0).shrink().min_w(240.0).child(
                    settings_text_field(
                        state,
                        "settings.max_background_wait_minutes",
                        &["settings", "max_background_wait_minutes"],
                        "Max background wait (minutes)",
                        "No limit",
                        Some("Minutes a finished child waits for background tasks."),
                        disabled,
                        theme,
                    ),
                ))
                .child(col().grow(1.0).shrink().min_w(240.0).child(
                    settings_text_field(
                        state,
                        "settings.output_retention_days",
                        &["settings", "output_retention_days"],
                        "Output retention (days)",
                        "Keep all",
                        Some("Days after an item closes before step output bodies are pruned."),
                        disabled,
                        theme,
                    ),
                )),
        )
        .child(field_divider(theme))
        .child(field_row(
            "Allow usage credits",
            Some("Continue running attempts on metered usage credits after a subscription plan hits its limit."),
            toggle_switch(
                "instance-allow-usage-credits",
                allow_credits,
                disabled,
                move |s: &mut AppState| {
                    let root = ensure_root_object(s);
                    let settings = ensure_nested_object(root, "settings");
                    if allow_credits {
                        settings.remove("allow_usage_credits");
                    } else {
                        settings.insert("allow_usage_credits".to_owned(), Value::Bool(true));
                    }
                    s.entity_editor.changed();
                },
                theme,
            ),
            theme,
        ))
        .child(field_divider(theme))
        .child(settings_text_field(
            state,
            "operator",
            &["operator"],
            "Operator login",
            "Optional GitHub login",
            Some("Recorded on UI approvals and messages, and authorized to answer asks on GitHub."),
            disabled,
            theme,
        ));

    let limits_card = settings_card(
        "Orchestrator & limits",
        Some("Polling cadence, runaway ceilings, retention, and operator attribution."),
        None,
        limits_body,
        theme,
    );

    // 2. Interface & Upgrades
    let web_pages = value_at(val, &["settings", "web_pages"])
        .and_then(Value::as_str)
        .unwrap_or("all");
    let upgrade_channel = value_at(val, &["settings", "upgrade_channel"])
        .and_then(Value::as_str)
        .unwrap_or("latest");
    let upgrade_mode = value_at(val, &["settings", "upgrade_mode"])
        .and_then(Value::as_str)
        .unwrap_or("propose");

    let interface_body = col()
        .w_full()
        .gap(4.0)
        .child(field_row(
            "Web pages",
            Some("Show every page, or only Overview, boards, tasks, runs, and loops."),
            choice_pills(
                "instance-web-pages",
                &[
                    ("all".to_owned(), "All".to_owned()),
                    ("essential".to_owned(), "Essential".to_owned()),
                ],
                web_pages,
                disabled,
                |s: &mut AppState, next: String| {
                    let root = ensure_root_object(s);
                    let settings = ensure_nested_object(root, "settings");
                    settings.insert("web_pages".to_owned(), Value::String(next));
                    s.entity_editor.changed();
                },
                theme,
            ),
            theme,
        ))
        .child(field_divider(theme))
        .child(field_row(
            "Upgrade channel",
            Some("Distribution channel checked when looking for newer server releases."),
            choice_pills(
                "instance-upgrade-channel",
                &[
                    ("latest".to_owned(), "Latest".to_owned()),
                    ("next".to_owned(), "Next".to_owned()),
                ],
                upgrade_channel,
                disabled,
                |s: &mut AppState, next: String| {
                    let root = ensure_root_object(s);
                    let settings = ensure_nested_object(root, "settings");
                    settings.insert("upgrade_channel".to_owned(), Value::String(next));
                    s.entity_editor.changed();
                },
                theme,
            ),
            theme,
        ))
        .child(field_divider(theme))
        .child(field_row(
            "Upgrade mode",
            Some("Disable checks, propose available upgrades, or install automatically when idle."),
            choice_pills(
                "instance-upgrade-mode",
                &[
                    ("off".to_owned(), "Off".to_owned()),
                    ("propose".to_owned(), "Propose".to_owned()),
                    ("automatic".to_owned(), "Automatic".to_owned()),
                ],
                upgrade_mode,
                disabled,
                |s: &mut AppState, next: String| {
                    let root = ensure_root_object(s);
                    let settings = ensure_nested_object(root, "settings");
                    settings.insert("upgrade_mode".to_owned(), Value::String(next));
                    s.entity_editor.changed();
                },
                theme,
            ),
            theme,
        ));

    let interface_card = settings_card(
        "Interface & upgrades",
        Some("Control visible operator views and automated server upgrade policy."),
        None,
        interface_body,
        theme,
    );

    // 3. Supervisor Brain
    let mut supervisor_body = supervisor_fields(state, disabled, theme);

    let persona_key = "settings.supervisor_persona";
    let persona_label = "Supervisor persona";
    let (persona, seed) = form_text_edit(state, persona_key, &["settings", "supervisor_persona"]);
    let problem = field_problem(state, persona_key);
    supervisor_body = supervisor_body
        .child(field_divider(theme))
        .child(field_block(
            persona_label,
            Some("Optional Markdown instructions for every supervisor turn."),
            problem,
            TextArea::new(&persona)
                .label(persona_label)
                .width(None)
                .rows(4)
                .return_inserts_newline(true)
                .scroll_bar(true)
                .invalid(problem.is_some())
                .read_only(disabled)
                .on_edit(move |s: &mut AppState| {
                    s.entity_editor
                        .form_inputs
                        .entry(persona_key.to_owned())
                        .or_insert_with(|| TextEdit::new(seed.clone()))
                })
                .on_change(|s: &mut AppState, _| s.entity_editor.changed())
                .build(&theme.kit)
                .key("instance-field-settings.supervisor_persona"),
            theme,
        ))
        .child(settings_text_field(
            state,
            "settings.supervisor_event_turns_per_day",
            &["settings", "supervisor_event_turns_per_day"],
            "Supervisor event turns per day",
            "Unlimited",
            Some("Maximum event turns queued per UTC day. Leave blank for no limit."),
            disabled,
            theme,
        ));

    let supervisor_card = settings_card(
        "Supervisor brain",
        Some("Configure the harness, model, and effort used for supervisor conversations."),
        None,
        supervisor_body,
        theme,
    );

    // 4. Tracing & plugins notice
    let tracing_enabled = val.get("tracing").is_some_and(Value::is_object);

    let mut plugins_note_row = row()
        .key("instance-plugins-note")
        .w_full()
        .justify_between()
        .center_y()
        .flex_wrap()
        .gap(8.0)
        .child(
            row()
                .gap(6.0)
                .center_y()
                .shrink()
                .min_w(0.0)
                .child(icon(&icons::INFO, 13.0).color(theme.colors.subtext0))
                .child(
                    text("Source polling and webhook delivery settings are configured under Plugins.")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .wrap(),
                ),
        );
    if state.is_admin() {
        plugins_note_row = plugins_note_row.child(
            Button::new("Open Plugins")
                .icon(&icons::PLUG)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                    s.request_navigate_tx(Route::Plugins, tx);
                })
                .build(&theme.kit)
                .key("instance-open-plugins-link"),
        );
    }

    let mut telemetry_body = col()
        .w_full()
        .gap(12.0)
        .child(plugins_note_row)
        .child(field_divider(theme))
        .child(field_row(
            "Enable OpenTelemetry tracing",
            Some("Export orchestrator spans to an OTLP/HTTP protobuf collector."),
            toggle_switch(
                "instance-tracing-enabled",
                tracing_enabled,
                disabled,
                move |s: &mut AppState| {
                    let root = ensure_root_object(s);
                    if tracing_enabled {
                        root.remove("tracing");
                    } else {
                        root.insert(
                            "tracing".to_owned(),
                            json!({ "otlp_url": "", "service_name": "usine" }),
                        );
                    }
                    s.entity_editor.form_inputs.remove("tracing.otlp_url");
                    s.entity_editor.form_inputs.remove("tracing.service_name");
                    s.entity_editor.changed();
                },
                theme,
            ),
            theme,
        ));

    if tracing_enabled {
        telemetry_body = telemetry_body.child(
            row()
                .w_full()
                .gap(14.0)
                .flex_wrap()
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .min_w(260.0)
                        .child(settings_text_field(
                            state,
                            "tracing.otlp_url",
                            &["tracing", "otlp_url"],
                            "OTLP URL",
                            "http://127.0.0.1:4318/v1/traces",
                            Some("Collector endpoint without credentials or query string."),
                            disabled,
                            theme,
                        )),
                )
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .min_w(200.0)
                        .child(settings_text_field(
                            state,
                            "tracing.service_name",
                            &["tracing", "service_name"],
                            "Service name",
                            "usine",
                            Some("Value of the service.name resource attribute."),
                            disabled,
                            theme,
                        )),
                ),
        );
    }

    telemetry_body = telemetry_body.child(
        row()
            .gap(6.0)
            .center_y()
            .child(icon(&icons::INFO, 13.0).color(theme.colors.subtext0))
            .child(
                text("Changes to OpenTelemetry tracing require a server restart.")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
                    .wrap(),
            ),
    );

    let telemetry_card = settings_card(
        "Tracing & plugins",
        Some("OpenTelemetry span export and plugin configuration."),
        None,
        telemetry_body,
        theme,
    );

    col()
        .key("instance-settings-form")
        .w_full()
        .gap(16.0)
        .child(limits_card)
        .child(interface_card)
        .child(supervisor_card)
        .child(telemetry_card)
}

pub(crate) fn supervisor_fields(state: &AppState, disabled: bool, theme: &UsineTheme) -> El {
    let val = &state.entity_editor.form_value;
    let supervisor_enabled =
        value_at(val, &["settings", "supervisor"]).is_some_and(Value::is_object);
    let default_harness = state
        .capabilities
        .supervisor_harnesses
        .first()
        .cloned()
        .unwrap_or_default();
    let default_effort = if state.capabilities.efforts.iter().any(|e| e == "medium") {
        "medium".to_owned()
    } else {
        state
            .capabilities
            .efforts
            .first()
            .cloned()
            .unwrap_or_else(|| "medium".to_owned())
    };

    let mut supervisor_body = col().w_full().gap(12.0).child(field_row(
        "Enable supervisor",
        Some(
            "Run an interactive supervisor that observes runs and answers operator conversations.",
        ),
        toggle_switch(
            "instance-supervisor-enabled",
            supervisor_enabled,
            disabled,
            move |s: &mut AppState| {
                let root = ensure_root_object(s);
                let settings = ensure_nested_object(root, "settings");
                if supervisor_enabled {
                    settings.remove("supervisor");
                } else {
                    settings.insert(
                        "supervisor".to_owned(),
                        json!({
                            "harness": default_harness,
                            "model": "",
                            "effort": default_effort,
                        }),
                    );
                }
                s.entity_editor
                    .form_inputs
                    .remove("settings.supervisor.model");
                s.entity_editor.changed();
            },
            theme,
        ),
        theme,
    ));

    if supervisor_enabled {
        let selected_harness = string_field_from_value(val, &["settings", "supervisor", "harness"]);
        let selected_effort_raw =
            string_field_from_value(val, &["settings", "supervisor", "effort"]);
        let selected_effort = if selected_effort_raw.trim().is_empty() {
            "medium".to_owned()
        } else {
            selected_effort_raw
        };

        let harness_opts = supervisor_harness_options(&state.capabilities, &selected_harness);
        let effort_opts = effort_options(&state.capabilities, &selected_effort);

        let placement = state
            .configuration
            .as_ref()
            .and_then(|c| c.settings.as_ref())
            .and_then(|s| s.supervisor_placement.as_deref());

        let harness_hint = match placement {
            Some("host") => {
                "Runs on this host with the harness's own login and tools. Only instance admins can ask it."
            }
            Some("container") => {
                "Runs in a read-only container on the orchestrator using the instance's credentials."
            }
            _ => "Harnesses capable of serving the supervisor role.",
        };

        let harness_control = if harness_opts.is_empty() {
            text("No supervisor-capable harnesses reported by server capabilities.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
        } else {
            choice_pills(
                "instance-supervisor-harness",
                &harness_opts,
                &selected_harness,
                disabled,
                |s: &mut AppState, next: String| {
                    let root = ensure_root_object(s);
                    let settings = ensure_nested_object(root, "settings");
                    let sup = ensure_nested_object(settings, "supervisor");
                    sup.insert("harness".to_owned(), Value::String(next));
                    s.entity_editor.changed();
                },
                theme,
            )
        };

        supervisor_body = supervisor_body
            .child(field_divider(theme))
            .child(field_block(
                "Harness",
                Some(harness_hint),
                field_problem(state, "settings.supervisor.harness"),
                harness_control,
                theme,
            ))
            .child(
                row()
                    .w_full()
                    .gap(14.0)
                    .flex_wrap()
                    .child(
                        col()
                            .grow(1.0)
                            .shrink()
                            .min_w(240.0)
                            .child(settings_text_field(
                                state,
                                "settings.supervisor.model",
                                &["settings", "supervisor", "model"],
                                "Model",
                                "Model identifier",
                                Some("Any model ID accepted by the selected harness."),
                                disabled,
                                theme,
                            )),
                    )
                    .child(col().grow(1.0).shrink().min_w(240.0).child(field_block(
                        "Effort",
                        Some("Reasoning effort passed to supervisor turns."),
                        field_problem(state, "settings.supervisor.effort"),
                        choice_pills(
                            "instance-supervisor-effort",
                            &effort_opts,
                            &selected_effort,
                            disabled,
                            |s: &mut AppState, next: String| {
                                let root = ensure_root_object(s);
                                let settings = ensure_nested_object(root, "settings");
                                let sup = ensure_nested_object(settings, "supervisor");
                                sup.insert("effort".to_owned(), Value::String(next));
                                s.entity_editor.changed();
                            },
                            theme,
                        ),
                        theme,
                    ))),
            );

        if let Some(own_tools_reason) = state
            .capabilities
            .harness(&selected_harness)
            .and_then(|h| h.own_tools.as_deref())
            .filter(|reason| !reason.trim().is_empty())
        {
            let description = match placement {
                Some("host") => format!(
                    "Supervisor runs on the host with this harness's own tools (admin-only): {own_tools_reason}"
                ),
                Some("container") => format!(
                    "This harness keeps its own tools; the read-only container limits what they reach: {own_tools_reason}"
                ),
                _ => format!(
                    "This harness keeps its own tools alongside supervisor placement: {own_tools_reason}"
                ),
            };
            supervisor_body = supervisor_body.child(
                Callout::warning()
                    .title("Harness keeps its own tools")
                    .description(description)
                    .build(&theme.kit)
                    .key("instance-supervisor-own-tools-warning"),
            );
        }
    }

    supervisor_body
}
