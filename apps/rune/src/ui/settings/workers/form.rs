//! Structured worker edit form (`local`, `ssh`, `cloudflare`): core settings, SSH machine,
//! container overrides, and credential gateway cards.

use rune::{Cursor, El, TextEdit, col, row, text};
use rune_kit::TextInput;
use serde_json::{Map, Value, json};
use usine_rune_core::api::types::WorkerConfigurationView;

use super::cloudflare::cloudflare_cards;
use super::form_fields::nested_text_field;
use super::helpers::dynamic_all_provider_ids;
use super::providers::ssh_provisioner_fields_section;
use super::serialize::{
    ensure_worker_object, get_path, get_path_str, parse_csv_unique, parse_optional_u64,
    set_nested_value,
};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    choice_pills, fact_row, field_block, field_divider, field_problem, field_row, settings_card,
    toggle_switch,
};

pub(super) fn worker_form_body(
    state: &AppState,
    worker_name: &str,
    live_worker: Option<&WorkerConfigurationView>,
    theme: &UsineTheme,
) -> El {
    let ed = &state.entity_editor;
    let busy = ed.saving;
    let safe_w = sanitize_key_segment(worker_name);

    let current_kind = match ed.form_value.get("kind").and_then(Value::as_str) {
        Some("ssh") => "ssh",
        Some("cloudflare") => "cloudflare",
        _ => "local",
    };
    let paused = ed
        .form_value
        .get("paused")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let kind_opts = vec![
        ("local".to_owned(), "Local".to_owned()),
        ("ssh".to_owned(), "SSH".to_owned()),
        ("cloudflare".to_owned(), "Cloudflare".to_owned()),
    ];
    let w_kind = worker_name.to_owned();
    let kind_pills = choice_pills(
        &format!("worker-kind-{safe_w}"),
        &kind_opts,
        current_kind,
        busy,
        move |s: &mut AppState, next_kind: String| {
            let cur_slots =
                parse_optional_u64(s.entity_editor.form_value.get("max_concurrent_attempts"))
                    .unwrap_or(1);
            let cur_paused = s
                .entity_editor
                .form_value
                .get("paused")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut next = Map::new();
            next.insert("name".to_owned(), Value::String(w_kind.clone()));
            next.insert("kind".to_owned(), Value::String(next_kind));
            next.insert("max_concurrent_attempts".to_owned(), json!(cur_slots));
            if cur_paused {
                next.insert("paused".to_owned(), Value::Bool(true));
            }
            s.entity_editor.form_value = Value::Object(next);
            s.entity_editor.form_inputs.clear();
            s.entity_editor.dirty = true;
        },
        theme,
    );

    let w_pause = worker_name.to_owned();
    let core_card = settings_card(
        "Core worker settings",
        Some(
            "Changes to concurrent attempts and Paused apply live; other changes require a server restart.",
        ),
        None,
        col()
            .w_full()
            .gap(14.0)
            .child(fact_row(
                "Worker name",
                text(worker_name.to_owned())
                    .font(theme.mono_sm())
                    .color(theme.colors.text),
                theme,
            ))
            .child(field_divider(theme))
            .child(field_block(
                "Kind",
                None,
                field_problem(state, "kind"),
                kind_pills,
                theme,
            ))
            .child(field_divider(theme))
            .child(nested_text_field(
                state,
                worker_name,
                &["max_concurrent_attempts"],
                "max_concurrent_attempts",
                "Max concurrent attempts",
                "1",
                Some("Maximum attempts running on this worker simultaneously (applies live)."),
                true,
                false,
                theme,
            ))
            .child(field_divider(theme))
            .child(field_row(
                "Paused",
                Some("Take no new attempts; running attempts finish cleanly (applies live)."),
                toggle_switch(
                    &format!("worker-paused-{safe_w}"),
                    paused,
                    busy,
                    move |s: &mut AppState| {
                        let cur = s
                            .entity_editor
                            .form_value
                            .get("paused")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let obj = ensure_worker_object(s, &w_pause);
                        if cur {
                            obj.remove("paused");
                        } else {
                            obj.insert("paused".to_owned(), Value::Bool(true));
                        }
                        s.entity_editor.dirty = true;
                    },
                    theme,
                ),
                theme,
            )),
        theme,
    );

    let mut form = col()
        .key(format!("worker-form-body-{safe_w}"))
        .w_full()
        .gap(16.0)
        .child(core_card);

    if current_kind == "ssh" {
        let prov_mode = get_path_str(&ed.form_value, &["provisioner", "provider"]);
        let mode_opts = vec![
            (String::new(), "Existing machine".to_owned()),
            ("hetzner".to_owned(), "Hetzner".to_owned()),
            ("boat".to_owned(), "Boat".to_owned()),
            ("boxd".to_owned(), "boxd".to_owned()),
        ];
        let w_mode = worker_name.to_owned();
        let mode_pills = choice_pills(
            &format!("worker-ssh-mode-{safe_w}"),
            &mode_opts,
            &prov_mode,
            busy,
            move |s: &mut AppState, val: String| {
                let obj = ensure_worker_object(s, &w_mode);
                if val.is_empty() {
                    obj.remove("provisioner");
                    obj.entry("destination".to_owned())
                        .or_insert_with(|| Value::String(String::new()));
                } else {
                    obj.remove("destination");
                    obj.remove("port");
                    obj.insert("provisioner".to_owned(), json!({ "provider": val }));
                }
                s.entity_editor.form_inputs.retain(|k, _| {
                    !k.starts_with("worker.provisioner.")
                        && !k.starts_with("worker.prov.")
                        && !k.starts_with("worker.hetzner.")
                        && k != "worker.destination"
                        && k != "worker.port"
                });
                s.entity_editor.dirty = true;
            },
            theme,
        );

        let mut ssh_body = col()
            .w_full()
            .gap(14.0)
            .child(field_block(
                "Machine provider",
                Some("Run on a long-lived SSH machine or provision one machine per attempt."),
                field_problem(state, "provisioner"),
                mode_pills,
                theme,
            ))
            .child(field_divider(theme))
            .child(nested_text_field(
                state,
                worker_name,
                &["root"],
                "root",
                "Working directory (root)",
                "/srv/usine",
                Some("Absolute path on the remote machine for cached clones and attempt checkouts."),
                false,
                false,
                theme,
            ))
            .child(nested_text_field(
                state,
                worker_name,
                &["identity_file"],
                "identity_file",
                "SSH identity file (optional)",
                "~/.ssh/id_ed25519",
                None,
                false,
                false,
                theme,
            ))
            .child(nested_text_field(
                state,
                worker_name,
                &["min_free_disk_gib"],
                "min_free_disk_gib",
                "Min free disk (GiB, optional)",
                "10",
                Some("Minimum free disk space required before starting an attempt. Zero disables the check."),
                true,
                false,
                theme,
            ));

        if prov_mode.is_empty() {
            ssh_body = ssh_body
                .child(field_divider(theme))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["destination"],
                    "destination",
                    "SSH destination",
                    "usine@worker.example.com",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["port"],
                    "port",
                    "SSH port (optional)",
                    "22",
                    None,
                    true,
                    false,
                    theme,
                ));
        } else {
            ssh_body = ssh_body
                .child(field_divider(theme))
                .child(ssh_provisioner_fields_section(
                    state,
                    worker_name,
                    &prov_mode,
                    theme,
                ));
        }

        form = form.child(settings_card(
            "SSH machine & provisioner",
            Some("Remote working directory, SSH access, and optional on-demand machine provider."),
            None,
            ssh_body,
            theme,
        ));

        // Container overrides card
        let applied = live_worker.and_then(|w| w.container_limits.as_ref());
        let cpu_hint = applied
            .map(|l| format!("Last preflight: {} CPUs. Derived when blank.", l.cpus))
            .unwrap_or_else(|| "Derived from host capacity at preflight when blank.".to_owned());
        let mem_hint = applied
            .map(|l| format!("Last preflight: {} MiB. Derived when blank.", l.memory_mib))
            .unwrap_or_else(|| "Derived from host capacity at preflight when blank.".to_owned());
        let pids_hint = applied
            .map(|l| format!("Last preflight: {} processes. Derived when blank.", l.pids))
            .unwrap_or_else(|| "Derived from host capacity at preflight when blank.".to_owned());

        let container_card = settings_card(
            "Container overrides (optional)",
            Some("Override the attempt container image or per-attempt resource limits."),
            None,
            col()
                .w_full()
                .gap(12.0)
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["container", "image"],
                    "container.image",
                    "Container image",
                    "Default release image",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["container", "cpus"],
                    "container.cpus",
                    "CPUs",
                    "e.g. 2",
                    Some(&cpu_hint),
                    false,
                    true,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["container", "memory_mib"],
                    "container.memory_mib",
                    "Memory (MiB)",
                    "e.g. 4096",
                    Some(&mem_hint),
                    true,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["container", "pids"],
                    "container.pids",
                    "Process limit (PIDs)",
                    "e.g. 1024",
                    Some(&pids_hint),
                    true,
                    false,
                    theme,
                )),
            theme,
        );
        form = form.child(container_card);

        // Optional Gateway card
        let gw_enabled = ed.form_value.get("gateway").is_some_and(Value::is_object);
        let w_gw = worker_name.to_owned();
        let gw_toggle = toggle_switch(
            &format!("worker-gateway-toggle-{safe_w}"),
            gw_enabled,
            busy,
            move |s: &mut AppState| {
                let cur = s
                    .entity_editor
                    .form_value
                    .get("gateway")
                    .is_some_and(Value::is_object);
                let obj = ensure_worker_object(s, &w_gw);
                if cur {
                    obj.remove("gateway");
                } else {
                    obj.insert("gateway".to_owned(), Value::Object(Map::new()));
                }
                s.entity_editor.form_inputs.retain(|k, _| {
                    !k.starts_with("worker.gateway.") && !k.starts_with("worker.tailnet.")
                });
                s.entity_editor.dirty = true;
            },
            theme,
        );

        let gw_body = if gw_enabled {
            let gw_prov_key = "worker.gateway.llm_providers".to_owned();
            let current_gw_provs = get_path(&ed.form_value, &["gateway", "llm_providers"])
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            let gw_prov_edit = ed
                .form_inputs
                .get(&gw_prov_key)
                .cloned()
                .unwrap_or_else(|| TextEdit::new(current_gw_provs));
            let gw_k_edit = gw_prov_key.clone();
            let gw_k_change = gw_prov_key.clone();
            let w_gwp = worker_name.to_owned();

            let mut gw_provs_control = col().w_full().gap(6.0).child(
                TextInput::new(&gw_prov_edit)
                    .placeholder("Comma-separated provider slots (leave blank for worker login)")
                    .width(None)
                    .read_only(busy)
                    .on_edit(move |s: &mut AppState| {
                        let cur =
                            get_path(&s.entity_editor.form_value, &["gateway", "llm_providers"])
                                .and_then(Value::as_array)
                                .map(|arr| {
                                    arr.iter()
                                        .filter_map(Value::as_str)
                                        .collect::<Vec<_>>()
                                        .join(", ")
                                })
                                .unwrap_or_default();
                        s.entity_editor
                            .form_inputs
                            .entry(gw_k_edit.clone())
                            .or_insert_with(|| TextEdit::new(cur))
                    })
                    .on_change(move |s: &mut AppState, _| {
                        let raw = s.entity_editor.form_input(&gw_k_change).text.clone();
                        let list = parse_csv_unique(&raw);
                        let obj = ensure_worker_object(s, &w_gwp);
                        let val = (!list.is_empty())
                            .then(|| Value::Array(list.into_iter().map(Value::String).collect()));
                        set_nested_value(obj, &["gateway", "llm_providers"], val);
                        s.entity_editor.dirty = true;
                    })
                    .build(&theme.kit)
                    .key(format!("worker-gw-providers-{safe_w}")),
            );

            let detected = dynamic_all_provider_ids(state);
            if !detected.is_empty() {
                let mut sug = row().w_full().gap(6.0).flex_wrap().center_y();
                for (idx, (id, _)) in detected.into_iter().enumerate() {
                    let chosen = id.clone();
                    let w_add_gwp = worker_name.to_owned();
                    let k_sync = gw_prov_key.clone();
                    sug = sug.child(
                        row()
                            .key(format!("worker-gw-prov-sug-{safe_w}-{idx}"))
                            .role("button")
                            .label(format!("Add {id}"))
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
                                let mut cur: Vec<String> = get_path(
                                    &s.entity_editor.form_value,
                                    &["gateway", "llm_providers"],
                                )
                                .and_then(Value::as_array)
                                .map(|a| {
                                    a.iter()
                                        .filter_map(Value::as_str)
                                        .map(ToOwned::to_owned)
                                        .collect()
                                })
                                .unwrap_or_default();
                                if !cur.contains(&chosen) {
                                    cur.push(chosen.clone());
                                    let joined = cur.join(", ");
                                    let obj = ensure_worker_object(s, &w_add_gwp);
                                    set_nested_value(
                                        obj,
                                        &["gateway", "llm_providers"],
                                        Some(Value::Array(
                                            cur.into_iter().map(Value::String).collect(),
                                        )),
                                    );
                                    s.entity_editor
                                        .form_inputs
                                        .insert(k_sync.clone(), TextEdit::new(joined));
                                    s.entity_editor.dirty = true;
                                }
                            })
                            .child(
                                text(format!("+ {id}"))
                                    .font(theme.mono_sm())
                                    .color(theme.colors.subtext1),
                            ),
                    );
                }
                gw_provs_control = gw_provs_control.child(sug);
            }

            col()
                .w_full()
                .gap(12.0)
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["gateway", "domain"],
                    "gateway.domain",
                    "Gateway domain",
                    "gw.internal",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["gateway", "destination"],
                    "gateway.destination",
                    "Gateway SSH destination",
                    "usine@gw.internal",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["gateway", "admin_port"],
                    "gateway.admin_port",
                    "Admin port (optional)",
                    "7070",
                    None,
                    true,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["gateway", "admin_token_env"],
                    "gateway.admin_token_env",
                    "Admin token variable",
                    "USINE_GATEWAY_ADMIN_TOKEN",
                    Some("Orchestrator environment variable containing the gateway admin token."),
                    false,
                    false,
                    theme,
                ))
                .child(field_block(
                    "LLM providers (optional)",
                    None,
                    field_problem(state, "gateway.llm_providers"),
                    gw_provs_control,
                    theme,
                ))
        } else {
            text("Disabled — attempts use direct credentials on the worker.")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0)
        };

        form = form.child(settings_card(
            "Credential gateway (optional)",
            Some("Proxy GitHub and LLM credentials over a private network so secrets never enter attempts."),
            Some(gw_toggle),
            gw_body,
            theme,
        ));
    } else if current_kind == "cloudflare" {
        let (cf_card, llm_card) = cloudflare_cards(state, worker_name, theme);
        form = form.child(cf_card).child(llm_card);
    }

    form
}
