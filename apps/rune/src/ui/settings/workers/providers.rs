//! SSH on-demand provisioner backend forms: Hetzner (with labels), Boat, boxd, and Tailnet.

use rune::{El, TextEdit, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, TextInput};
use serde_json::{Map, Value};

use super::form_fields::{
    nested_text_field, provisioner_api_keys_editor, provisioner_timings_section,
};
use super::helpers::BOAT_SIZES;
use super::serialize::{
    ensure_worker_object, get_path, get_path_str, parse_csv_unique, set_nested_value,
};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    choice_pills, field_block, field_divider, field_problem, field_row, toggle_switch,
};

pub(super) fn ssh_provisioner_fields_section(
    state: &AppState,
    worker_name: &str,
    provider: &str,
    theme: &UsineTheme,
) -> El {
    let ed = &state.entity_editor;
    let busy = ed.saving;
    let safe_w = sanitize_key_segment(worker_name);

    let mut sec = col().w_full().gap(12.0).child(nested_text_field(
        state,
        worker_name,
        &["provisioner", "token_env"],
        "provisioner.token_env",
        "Provider token variable",
        "e.g. HETZNER_API_TOKEN",
        Some("Orchestrator environment variable containing the provider API token."),
        false,
        false,
        theme,
    ));

    match provider {
        "hetzner" => {
            sec = sec
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "server_type"],
                    "provisioner.server_type",
                    "Server type",
                    "e.g. cx33",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "location"],
                    "provisioner.location",
                    "Location",
                    "e.g. nbg1",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "image"],
                    "provisioner.image",
                    "Image or snapshot",
                    "e.g. debian-13 or snapshot ID",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "ssh_key"],
                    "provisioner.ssh_key",
                    "SSH key name",
                    "Registered Hetzner SSH key name",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "ssh_user"],
                    "provisioner.ssh_user",
                    "SSH user (optional)",
                    "usine",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "network"],
                    "provisioner.network",
                    "Private network (optional)",
                    "Required when using a gateway",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "firewall"],
                    "provisioner.firewall",
                    "Firewall (optional)",
                    "Hetzner firewall name",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(hetzner_labels_editor(state, worker_name, theme));
        }
        "boat" => {
            let current_sz = get_path_str(&ed.form_value, &["provisioner", "size"]);
            let sz_opts: Vec<(String, String)> = BOAT_SIZES
                .iter()
                .map(|&s| (s.to_owned(), s.to_owned()))
                .collect();
            let w_sz = worker_name.to_owned();
            let sz_pills = choice_pills(
                &format!("worker-boat-size-{safe_w}"),
                &sz_opts,
                if current_sz.is_empty() {
                    "default"
                } else {
                    current_sz.as_str()
                },
                busy,
                move |s: &mut AppState, val: String| {
                    let obj = ensure_worker_object(s, &w_sz);
                    set_nested_value(obj, &["provisioner", "size"], Some(Value::String(val)));
                    s.entity_editor.dirty = true;
                },
                theme,
            );
            sec = sec
                .child(field_block(
                    "Machine size",
                    None,
                    field_problem(state, "provisioner.size"),
                    sz_pills,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "snapshot"],
                    "provisioner.snapshot",
                    "Snapshot (optional)",
                    "Saved Boat snapshot name",
                    None,
                    false,
                    false,
                    theme,
                ));
        }
        "boxd" => {
            let isolated = get_path(&ed.form_value, &["provisioner", "isolated"])
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let w_iso = worker_name.to_owned();
            let egress_key = "worker.provisioner.egress".to_owned();
            let current_egress = get_path(&ed.form_value, &["provisioner", "egress"])
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            let egress_edit = ed
                .form_inputs
                .get(&egress_key)
                .cloned()
                .unwrap_or_else(|| TextEdit::new(current_egress.clone()));
            let eg_k_edit = egress_key.clone();
            let eg_k_change = egress_key.clone();
            let w_eg = worker_name.to_owned();

            let egress_input = TextInput::new(&egress_edit)
                .placeholder("Comma-separated hosts, CIDRs, or none (blank for unrestricted)")
                .width(None)
                .invalid(field_problem(state, "provisioner.egress").is_some())
                .read_only(busy)
                .on_edit(move |s: &mut AppState| {
                    let cur = get_path(&s.entity_editor.form_value, &["provisioner", "egress"])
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
                        .entry(eg_k_edit.clone())
                        .or_insert_with(|| TextEdit::new(cur))
                })
                .on_change(move |s: &mut AppState, _| {
                    let raw = s.entity_editor.form_input(&eg_k_change).text.clone();
                    let list = parse_csv_unique(&raw);
                    let obj = ensure_worker_object(s, &w_eg);
                    let val = (!list.is_empty())
                        .then(|| Value::Array(list.into_iter().map(Value::String).collect()));
                    set_nested_value(obj, &["provisioner", "egress"], val);
                    s.entity_editor.dirty = true;
                })
                .build(&theme.kit)
                .key(format!("worker-boxd-egress-{safe_w}"));

            sec = sec
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "snapshot"],
                    "provisioner.snapshot",
                    "Snapshot",
                    "boxd snapshot name",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "region"],
                    "provisioner.region",
                    "Region (optional)",
                    "e.g. fra or nyc",
                    Some("Leave blank to create machines where the endpoint runs them."),
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "size"],
                    "provisioner.size",
                    "Expected size (optional)",
                    "e.g. 2x8",
                    Some("Format <vcpu>x<GiB>. Leave blank to accept the snapshot's size."),
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "endpoint"],
                    "provisioner.endpoint",
                    "Cluster endpoint (optional)",
                    "https://boxd.example.com:9443",
                    Some("Leave blank for the hosted service."),
                    false,
                    false,
                    theme,
                ))
                .child(field_row(
                    "Isolated",
                    Some("Run each boxd machine in an isolated sandbox."),
                    toggle_switch(
                        &format!("worker-boxd-isolated-{safe_w}"),
                        isolated,
                        busy,
                        move |s: &mut AppState| {
                            let cur =
                                get_path(&s.entity_editor.form_value, &["provisioner", "isolated"])
                                    .and_then(Value::as_bool)
                                    .unwrap_or(true);
                            let obj = ensure_worker_object(s, &w_iso);
                            set_nested_value(
                                obj,
                                &["provisioner", "isolated"],
                                Some(Value::Bool(!cur)),
                            );
                            s.entity_editor.dirty = true;
                        },
                        theme,
                    ),
                    theme,
                ))
                .child(field_block(
                    "Egress allowlist (optional)",
                    Some("Comma-separated hostnames or public CIDRs; leave empty for unrestricted egress."),
                    field_problem(state, "provisioner.egress"),
                    egress_input,
                    theme,
                ));
        }
        _ => {}
    }

    if provider == "boat" || provider == "boxd" {
        let tailnet_enabled =
            get_path(&ed.form_value, &["provisioner", "tailnet"]).is_some_and(Value::is_object);
        let w_tn = worker_name.to_owned();
        sec = sec.child(field_divider(theme)).child(field_row(
            "Join a tailnet",
            Some("Attach provisioned machines to Tailscale for private gateway routing."),
            toggle_switch(
                &format!("worker-prov-tailnet-{safe_w}"),
                tailnet_enabled,
                busy,
                move |s: &mut AppState| {
                    let cur = get_path(&s.entity_editor.form_value, &["provisioner", "tailnet"])
                        .is_some_and(Value::is_object);
                    let obj = ensure_worker_object(s, &w_tn);
                    set_nested_value(
                        obj,
                        &["provisioner", "tailnet"],
                        (!cur).then(|| Value::Object(Map::new())),
                    );
                    s.entity_editor
                        .form_inputs
                        .retain(|k, _| !k.starts_with("worker.provisioner.tailnet."));
                    s.entity_editor.dirty = true;
                },
                theme,
            ),
            theme,
        ));
        if tailnet_enabled {
            sec = sec
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "tailnet", "gateway_address"],
                    "provisioner.tailnet.gateway_address",
                    "Tailnet gateway address",
                    "100.64.x.x",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "tailnet", "client_id_env"],
                    "provisioner.tailnet.client_id_env",
                    "Tailnet OAuth client ID variable",
                    "TAILSCALE_CLIENT_ID",
                    None,
                    false,
                    false,
                    theme,
                ))
                .child(nested_text_field(
                    state,
                    worker_name,
                    &["provisioner", "tailnet", "client_secret_env"],
                    "provisioner.tailnet.client_secret_env",
                    "Tailnet OAuth client secret variable",
                    "TAILSCALE_CLIENT_SECRET",
                    None,
                    false,
                    false,
                    theme,
                ));
        }
    }

    sec = sec
        .child(field_divider(theme))
        .child(provisioner_api_keys_editor(state, worker_name, theme))
        .child(field_divider(theme))
        .child(provisioner_timings_section(state, worker_name, theme));

    sec
}

fn hetzner_labels_editor(state: &AppState, worker_name: &str, theme: &UsineTheme) -> El {
    let ed = &state.entity_editor;
    let busy = ed.saving;
    let safe_w = sanitize_key_segment(worker_name);

    let existing: Vec<(String, String)> = get_path(&ed.form_value, &["provisioner", "labels"])
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect()
        })
        .unwrap_or_default();

    let mut rows = col().w_full().gap(6.0);
    for (idx, (k, v)) in existing.iter().enumerate() {
        let rm_key = k.clone();
        let w_rm = worker_name.to_owned();
        rows = rows.child(
            row()
                .key(format!("worker-hetzner-lbl-{safe_w}-{idx}"))
                .w_full()
                .px(10.0)
                .py(6.0)
                .gap(8.0)
                .center_y()
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.surface0.alpha(0.32))
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text(format!("{k}={v}"))
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .truncate(),
                )
                .child(
                    IconButton::new(&icons::CLOSE)
                        .label(format!("Remove label {k}"))
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .disabled(busy)
                        .on_press(move |s: &mut AppState| {
                            let obj = ensure_worker_object(s, &w_rm);
                            if let Some(map) = obj
                                .get_mut("provisioner")
                                .and_then(Value::as_object_mut)
                                .and_then(|p| p.get_mut("labels"))
                                .and_then(Value::as_object_mut)
                            {
                                map.remove(&rm_key);
                            }
                            s.entity_editor.dirty = true;
                        })
                        .build(&theme.kit)
                        .key(format!("worker-hetzner-lbl-rm-{safe_w}-{idx}")),
                ),
        );
    }

    let k_key = "worker.hetzner.new_label_key".to_owned();
    let v_key = "worker.hetzner.new_label_val".to_owned();
    let k_edit = ed.form_input(&k_key);
    let v_edit = ed.form_input(&v_key);
    let k_k_edit = k_key.clone();
    let v_k_edit = v_key.clone();
    let k_k_add = k_key.clone();
    let v_k_add = v_key.clone();
    let w_add = worker_name.to_owned();
    let can_add = !busy && !k_edit.text.trim().is_empty();

    rows = rows.child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .flex_wrap()
            .child(
                col().grow(1.0).shrink().min_w(130.0).child(
                    TextInput::new(&k_edit)
                        .placeholder("Label key")
                        .width(None)
                        .read_only(busy)
                        .on_edit(move |s: &mut AppState| {
                            s.entity_editor.form_input_mut(k_k_edit.clone())
                        })
                        .build(&theme.kit)
                        .key(format!("worker-hetzner-lbl-key-{safe_w}")),
                ),
            )
            .child(
                col().grow(1.0).shrink().min_w(130.0).child(
                    TextInput::new(&v_edit)
                        .placeholder("Label value")
                        .width(None)
                        .read_only(busy)
                        .on_edit(move |s: &mut AppState| {
                            s.entity_editor.form_input_mut(v_k_edit.clone())
                        })
                        .build(&theme.kit)
                        .key(format!("worker-hetzner-lbl-val-{safe_w}")),
                ),
            )
            .child(
                Button::new("Add")
                    .icon(&icons::PLUS)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .disabled(!can_add)
                    .on_press(move |s: &mut AppState| {
                        let k = s.entity_editor.form_input(&k_k_add).text.trim().to_owned();
                        let v = s.entity_editor.form_input(&v_k_add).text.trim().to_owned();
                        if k.is_empty() {
                            return;
                        }
                        let obj = ensure_worker_object(s, &w_add);
                        let prov = obj
                            .entry("provisioner".to_owned())
                            .or_insert_with(|| Value::Object(Map::new()));
                        if let Some(pmap) = prov.as_object_mut() {
                            let labels = pmap
                                .entry("labels".to_owned())
                                .or_insert_with(|| Value::Object(Map::new()));
                            if let Some(lmap) = labels.as_object_mut() {
                                lmap.insert(k, Value::String(v));
                            }
                        }
                        s.entity_editor
                            .form_inputs
                            .insert(k_k_add.clone(), TextEdit::default());
                        s.entity_editor
                            .form_inputs
                            .insert(v_k_add.clone(), TextEdit::default());
                        s.entity_editor.dirty = true;
                    })
                    .build(&theme.kit)
                    .key(format!("worker-hetzner-lbl-add-{safe_w}")),
            ),
    );

    field_block(
        "Machine labels (optional)",
        Some("Extra Hetzner server labels; keys starting with usine- are reserved."),
        field_problem(state, "provisioner.labels"),
        rows,
        theme,
    )
}
