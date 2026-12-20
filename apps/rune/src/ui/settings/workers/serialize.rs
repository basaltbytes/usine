//! Worker form-value accessors, numeric field validation, and strict `WorkerFromYaml` JSON serialization.

use std::collections::HashSet;

use serde_json::{Map, Value, json};
use usine_rune_core::api::types::{ConfigurationEntityKey, EntityConfigProblem};

use crate::state::AppState;
use crate::ui::settings::editor::set_optional;

pub(super) fn ensure_worker_object<'a>(
    state: &'a mut AppState,
    name: &str,
) -> &'a mut Map<String, Value> {
    if !state.entity_editor.form_value.is_object() {
        state.entity_editor.form_value = json!({
            "name": name,
            "kind": "local",
            "max_concurrent_attempts": 1
        });
    }
    match state.entity_editor.form_value.as_object_mut() {
        Some(obj) => obj,
        None => unreachable!("form_value was just initialized to a JSON object"),
    }
}

pub(super) fn get_path<'a>(root: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut cur = root;
    for seg in path {
        cur = cur.get(*seg)?;
    }
    Some(cur)
}

pub(super) fn get_path_str(root: &Value, path: &[&str]) -> String {
    match get_path(root, path) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

pub(super) fn set_nested_value(root: &mut Map<String, Value>, path: &[&str], val: Option<Value>) {
    if path.is_empty() {
        return;
    }
    if path.len() == 1 {
        set_optional(root, path[0], val);
        return;
    }
    let head = path[0].to_owned();
    let tail = &path[1..];
    if val.is_none() && !root.contains_key(&head) {
        return;
    }
    let child = root
        .entry(head.clone())
        .or_insert_with(|| Value::Object(Map::new()));
    if !child.is_object() {
        *child = Value::Object(Map::new());
    }
    if let Some(map) = child.as_object_mut() {
        set_nested_value(map, tail, val);
    }
}

fn parse_optional_u64_value(val: Option<&Value>) -> Option<Value> {
    match val? {
        Value::Number(n) => n.as_u64().map(|v| json!(v)),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else if let Ok(n) = trimmed.parse::<u64>() {
                Some(json!(n))
            } else {
                Some(Value::String(trimmed.to_owned()))
            }
        }
        _ => None,
    }
}

fn parse_optional_f64_value(val: Option<&Value>) -> Option<Value> {
    match val? {
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()).map(|v| json!(v)),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else if let Ok(f) = trimmed.parse::<f64>()
                && f.is_finite()
            {
                Some(json!(f))
            } else {
                Some(Value::String(trimmed.to_owned()))
            }
        }
        _ => None,
    }
}

pub(super) fn invalid_numeric_message(
    raw: &str,
    as_number: bool,
    as_float: bool,
) -> Option<&'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if as_float {
        let valid = trimmed
            .parse::<f64>()
            .ok()
            .is_some_and(|f| f.is_finite() && f > 0.0);
        if !valid {
            return Some("Enter a positive number.");
        }
    } else if as_number && trimmed.parse::<u64>().is_err() {
        return Some("Enter a whole number.");
    }
    None
}

fn push_numeric_problem(
    problems: &mut Vec<EntityConfigProblem>,
    worker_name: &str,
    form: &Value,
    path: &[&str],
    as_float: bool,
    min_one: bool,
) {
    let Some(val) = get_path(form, path) else {
        return;
    };
    let message = match val {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else if as_float {
                if trimmed
                    .parse::<f64>()
                    .ok()
                    .is_some_and(|f| f.is_finite() && f > 0.0)
                {
                    None
                } else {
                    Some("Enter a positive number.")
                }
            } else {
                match trimmed.parse::<u64>() {
                    Ok(0) if min_one => Some("Must be at least 1."),
                    Ok(_) => None,
                    Err(_) => Some("Enter a whole number."),
                }
            }
        }
        Value::Number(n) => {
            if as_float {
                if n.as_f64().is_some_and(|f| f.is_finite() && f > 0.0) {
                    None
                } else {
                    Some("Enter a positive number.")
                }
            } else if min_one && n.as_u64() == Some(0) {
                Some("Must be at least 1.")
            } else if n.as_u64().is_none() {
                Some("Enter a whole number.")
            } else {
                None
            }
        }
        _ => None,
    };
    if let Some(msg) = message {
        problems.push(EntityConfigProblem {
            entity: ConfigurationEntityKey::new("worker", worker_name),
            path: path
                .iter()
                .map(|s| Value::String((*s).to_owned()))
                .collect(),
            message: msg.to_owned(),
            expression: None,
            position: None,
        });
    }
}

/// Validates active numeric worker form fields before save so unparseable strings are never
/// silently coerced to defaults or dropped.
pub(crate) fn validate_worker_numeric_fields(
    form: &Value,
    worker_name: &str,
) -> Vec<EntityConfigProblem> {
    let mut problems = Vec::new();
    let kind = form.get("kind").and_then(Value::as_str).unwrap_or("local");
    push_numeric_problem(
        &mut problems,
        worker_name,
        form,
        &["max_concurrent_attempts"],
        false,
        true,
    );
    if kind == "ssh" {
        push_numeric_problem(
            &mut problems,
            worker_name,
            form,
            &["min_free_disk_gib"],
            false,
            false,
        );
        let has_provisioner = get_path(form, &["provisioner", "provider"])
            .and_then(Value::as_str)
            .is_some_and(|p| !p.trim().is_empty());
        if has_provisioner {
            for timing_key in [
                "ssh_wait",
                "creation_backoff_min",
                "creation_backoff_max",
                "machine_check_interval",
            ] {
                push_numeric_problem(
                    &mut problems,
                    worker_name,
                    form,
                    &["provisioner", "timings", timing_key],
                    false,
                    false,
                );
            }
        } else {
            push_numeric_problem(&mut problems, worker_name, form, &["port"], false, true);
        }
        push_numeric_problem(
            &mut problems,
            worker_name,
            form,
            &["container", "cpus"],
            true,
            false,
        );
        for key in ["memory_mib", "pids", "shm_size_mib", "tmpfs_size_mib"] {
            push_numeric_problem(
                &mut problems,
                worker_name,
                form,
                &["container", key],
                false,
                true,
            );
        }
        if form.get("gateway").is_some_and(Value::is_object) {
            push_numeric_problem(
                &mut problems,
                worker_name,
                form,
                &["gateway", "admin_port"],
                false,
                true,
            );
        }
    }
    problems
}

fn clean_opt_string(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

pub(super) fn parse_csv_unique(raw: &str) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for item in raw.split(',') {
        let trimmed = item.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_owned()) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

fn required_strings(map: &mut Map<String, Value>, keys: &[&str]) {
    for &key in keys {
        let value = clean_opt_string(map.get(key)).unwrap_or_default();
        map.insert(key.into(), Value::String(value));
    }
}

fn optional_strings(map: &mut Map<String, Value>, keys: &[&str]) {
    for &key in keys {
        let value = clean_opt_string(map.get(key)).map(Value::String);
        set_optional(map, key, value);
    }
}

fn optional_numbers(map: &mut Map<String, Value>, keys: &[&str]) {
    for &key in keys {
        let value = parse_optional_u64_value(map.get(key));
        set_optional(map, key, value);
    }
}

fn clean_list(map: &mut Map<String, Value>, key: &str) {
    if let Some(list) = map.get_mut(key).and_then(Value::as_array_mut) {
        let mut seen = HashSet::new();
        list.retain_mut(|item| {
            let Some(text) = clean_opt_string(Some(item)) else {
                return false;
            };
            *item = Value::String(text.clone());
            seen.insert(text)
        });
        if list.is_empty() {
            map.remove(key);
        }
    }
}

fn clean_provisioner(prov: &mut Map<String, Value>) {
    match prov.get("provider").and_then(Value::as_str) {
        Some("hetzner") => {
            required_strings(
                prov,
                &["token_env", "server_type", "location", "image", "ssh_key"],
            );
            optional_strings(prov, &["network", "firewall", "ssh_user"]);
        }
        Some("boat") => {
            required_strings(prov, &["token_env"]);
            optional_strings(prov, &["size", "snapshot"]);
        }
        Some("boxd") => {
            required_strings(prov, &["token_env", "snapshot"]);
            optional_strings(prov, &["endpoint", "region", "size"]);
            clean_list(prov, "egress");
        }
        _ => return,
    }

    if let Some(tailnet) = prov.get_mut("tailnet").and_then(Value::as_object_mut) {
        required_strings(
            tailnet,
            &["gateway_address", "client_id_env", "client_secret_env"],
        );
    }
    for key in ["labels", "api_keys"] {
        if let Some(entries) = prov.get_mut(key).and_then(Value::as_object_mut) {
            entries.retain(|name, value| {
                !name.trim().is_empty()
                    && (key == "labels" || value.as_str().is_none_or(|s| !s.trim().is_empty()))
            });
            if entries.is_empty() {
                prov.remove(key);
            }
        }
    }
    if let Some(timings) = prov.get_mut("timings").and_then(Value::as_object_mut) {
        optional_numbers(
            timings,
            &[
                "ssh_wait",
                "creation_backoff_min",
                "creation_backoff_max",
                "machine_check_interval",
            ],
        );
        if timings.is_empty() {
            prov.remove("timings");
        }
    }
}

fn clean_ssh(worker: &mut Map<String, Value>) {
    required_strings(worker, &["root"]);
    optional_strings(worker, &["identity_file"]);
    optional_numbers(worker, &["min_free_disk_gib"]);

    if let Some(provisioner) = worker.get_mut("provisioner").and_then(Value::as_object_mut) {
        clean_provisioner(provisioner);
        worker.remove("destination");
        worker.remove("port");
        worker.remove("tailnet");
    } else {
        required_strings(worker, &["destination"]);
        optional_numbers(worker, &["port"]);
        if let Some(tailnet) = worker.get_mut("tailnet").and_then(Value::as_object_mut) {
            optional_strings(tailnet, &["gateway_address"]);
            if tailnet.is_empty() {
                worker.remove("tailnet");
            }
        }
    }

    if let Some(container) = worker.get_mut("container").and_then(Value::as_object_mut) {
        optional_strings(container, &["image"]);
        let cpus = parse_optional_f64_value(container.get("cpus"));
        set_optional(container, "cpus", cpus);
        optional_numbers(
            container,
            &["memory_mib", "pids", "shm_size_mib", "tmpfs_size_mib"],
        );
        if container.is_empty() {
            worker.remove("container");
        }
    }
    if let Some(gateway) = worker.get_mut("gateway").and_then(Value::as_object_mut) {
        required_strings(gateway, &["domain", "destination", "admin_token_env"]);
        optional_numbers(gateway, &["admin_port"]);
        clean_list(gateway, "llm_providers");
    }
}

fn clean_cloudflare(worker: &mut Map<String, Value>) {
    required_strings(
        worker,
        &[
            "worker_url",
            "access_client_id_env",
            "access_client_secret_env",
            "image",
        ],
    );
    optional_strings(worker, &["instance_type"]);
    if let Some(providers) = worker
        .get_mut("llm_providers")
        .and_then(Value::as_array_mut)
    {
        let mut seen = HashSet::new();
        providers.retain_mut(|entry| {
            let Some(item) = entry.as_object_mut() else {
                return false;
            };
            optional_strings(item, &["provider", "api_key_env"]);
            item.contains_key("api_key_env")
                && item
                    .get("provider")
                    .and_then(Value::as_str)
                    .is_some_and(|provider| seen.insert(provider.to_owned()))
        });
        if providers.is_empty() {
            worker.remove("llm_providers");
        }
    }
}

/// Discard only the previous kind's fields when switching. A new form has no previous kind.
fn remove_inactive_fields(worker: &mut Map<String, Value>, previous: Option<&str>, kind: &str) {
    const SSH: &[&str] = &[
        "destination",
        "port",
        "provisioner",
        "identity_file",
        "root",
        "min_free_disk_gib",
        "gateway",
        "tailnet",
        "container",
    ];
    const CLOUDFLARE: &[&str] = &[
        "worker_url",
        "access_client_id_env",
        "access_client_secret_env",
        "image",
        "instance_type",
        "llm_providers",
    ];
    for (owner, fields) in [("ssh", SSH), ("cloudflare", CLOUDFLARE)] {
        if kind != owner && previous.is_none_or(|old| old == owner) {
            for &key in fields {
                worker.remove(key);
            }
        }
    }
}

pub(super) fn set_worker_kind(worker: &mut Map<String, Value>, kind: &str) {
    let previous = worker.insert("kind".into(), Value::from(kind));
    remove_inactive_fields(worker, previous.as_ref().and_then(Value::as_str), kind);
}

pub(crate) enum WorkerMode {
    Create,
    Edit,
}

pub(crate) fn build_worker_json(form: &Value, name: &str, mode: WorkerMode) -> Value {
    let mut worker = form.as_object().cloned().unwrap_or_default();
    let kind = form.get("kind").and_then(Value::as_str).unwrap_or("local");
    worker.insert("name".into(), Value::from(name.trim()));
    worker.insert("kind".into(), Value::from(kind));
    if matches!(mode, WorkerMode::Create) {
        remove_inactive_fields(&mut worker, None, kind);
    }
    let attempts =
        parse_optional_u64_value(form.get("max_concurrent_attempts")).unwrap_or(json!(1));
    worker.insert("max_concurrent_attempts".into(), attempts);
    if worker.get("paused") == Some(&Value::Bool(false)) {
        worker.remove("paused");
    }

    match kind {
        "ssh" => clean_ssh(&mut worker),
        "cloudflare" => clean_cloudflare(&mut worker),
        _ => {}
    }
    Value::Object(worker)
}
