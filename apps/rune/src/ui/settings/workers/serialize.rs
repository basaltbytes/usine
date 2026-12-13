//! Worker form-value accessors, numeric field validation, and strict `WorkerFromYaml` JSON serialization.

use std::collections::HashSet;

use serde_json::{Map, Value, json};
use usine_rune_core::api::types::{ConfigurationEntityKey, EntityConfigProblem};

use super::helpers::{BOAT_SIZES, CLOUDFLARE_INSTANCE_TYPES};
use crate::state::AppState;

pub(super) fn seed_new_worker_value() -> Value {
    json!({
        "kind": "local",
        "max_concurrent_attempts": 1
    })
}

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
        let key = path[0].to_owned();
        if let Some(v) = val {
            root.insert(key, v);
        } else {
            root.remove(&key);
        }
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

pub(super) fn parse_optional_u64(val: Option<&Value>) -> Option<u64> {
    match val? {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => s.trim().parse::<u64>().ok(),
        _ => None,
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
            path: path.iter().map(|s| Value::String((*s).to_owned())).collect(),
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

fn insert_opt_str(map: &mut Map<String, Value>, key: &str, src: &Value) {
    if let Some(s) = clean_opt_string(src.get(key)) {
        map.insert(key.to_owned(), Value::String(s));
    }
}

fn insert_opt_u64(map: &mut Map<String, Value>, key: &str, src: &Value) {
    if let Some(v) = parse_optional_u64_value(src.get(key)) {
        map.insert(key.to_owned(), v);
    }
}

fn build_provisioner_json(prov: &Value) -> Option<Value> {
    let provider = clean_opt_string(prov.get("provider"))?;
    if !matches!(provider.as_str(), "hetzner" | "boat" | "boxd") {
        return None;
    }

    let mut out = Map::new();
    out.insert("provider".to_owned(), Value::String(provider.clone()));
    out.insert(
        "token_env".to_owned(),
        Value::String(clean_opt_string(prov.get("token_env")).unwrap_or_default()),
    );

    match provider.as_str() {
        "hetzner" => {
            out.insert(
                "server_type".to_owned(),
                Value::String(clean_opt_string(prov.get("server_type")).unwrap_or_default()),
            );
            out.insert(
                "location".to_owned(),
                Value::String(clean_opt_string(prov.get("location")).unwrap_or_default()),
            );
            out.insert(
                "image".to_owned(),
                Value::String(clean_opt_string(prov.get("image")).unwrap_or_default()),
            );
            out.insert(
                "ssh_key".to_owned(),
                Value::String(clean_opt_string(prov.get("ssh_key")).unwrap_or_default()),
            );
            insert_opt_str(&mut out, "network", prov);
            insert_opt_str(&mut out, "firewall", prov);
            insert_opt_str(&mut out, "ssh_user", prov);

            if let Some(labels) = prov.get("labels").and_then(Value::as_object) {
                let mut clean_labels = Map::new();
                for (k, v) in labels {
                    let kt = k.trim();
                    if !kt.is_empty()
                        && let Some(vs) = v.as_str()
                    {
                        clean_labels.insert(kt.to_owned(), Value::String(vs.trim().to_owned()));
                    }
                }
                if !clean_labels.is_empty() {
                    out.insert("labels".to_owned(), Value::Object(clean_labels));
                }
            }
        }
        "boat" => {
            if let Some(sz) = clean_opt_string(prov.get("size"))
                && BOAT_SIZES.contains(&sz.as_str())
            {
                out.insert("size".to_owned(), Value::String(sz));
            }
            insert_opt_str(&mut out, "snapshot", prov);
            if let Some(tn) = prov.get("tailnet").and_then(Value::as_object) {
                let mut clean_tn = Map::new();
                clean_tn.insert(
                    "gateway_address".to_owned(),
                    Value::String(
                        clean_opt_string(tn.get("gateway_address")).unwrap_or_default(),
                    ),
                );
                clean_tn.insert(
                    "client_id_env".to_owned(),
                    Value::String(clean_opt_string(tn.get("client_id_env")).unwrap_or_default()),
                );
                clean_tn.insert(
                    "client_secret_env".to_owned(),
                    Value::String(
                        clean_opt_string(tn.get("client_secret_env")).unwrap_or_default(),
                    ),
                );
                out.insert("tailnet".to_owned(), Value::Object(clean_tn));
            }
        }
        "boxd" => {
            out.insert(
                "snapshot".to_owned(),
                Value::String(clean_opt_string(prov.get("snapshot")).unwrap_or_default()),
            );
            insert_opt_str(&mut out, "endpoint", prov);
            insert_opt_str(&mut out, "region", prov);
            insert_opt_str(&mut out, "size", prov);
            if let Some(iso) = prov.get("isolated").and_then(Value::as_bool) {
                out.insert("isolated".to_owned(), Value::Bool(iso));
            }
            if let Some(arr) = prov.get("egress").and_then(Value::as_array) {
                let mut seen: HashSet<String> = HashSet::new();
                let entries: Vec<Value> = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && seen.insert((*s).to_owned()))
                    .map(|s| Value::String(s.to_owned()))
                    .collect();
                if !entries.is_empty() {
                    out.insert("egress".to_owned(), Value::Array(entries));
                }
            }
            if let Some(tn) = prov.get("tailnet").and_then(Value::as_object) {
                let mut clean_tn = Map::new();
                clean_tn.insert(
                    "gateway_address".to_owned(),
                    Value::String(
                        clean_opt_string(tn.get("gateway_address")).unwrap_or_default(),
                    ),
                );
                clean_tn.insert(
                    "client_id_env".to_owned(),
                    Value::String(clean_opt_string(tn.get("client_id_env")).unwrap_or_default()),
                );
                clean_tn.insert(
                    "client_secret_env".to_owned(),
                    Value::String(
                        clean_opt_string(tn.get("client_secret_env")).unwrap_or_default(),
                    ),
                );
                out.insert("tailnet".to_owned(), Value::Object(clean_tn));
            }
        }
        _ => {}
    }

    // Common optional provisioner fields: `api_keys`, `timings`, `reuse`.
    if let Some(keys) = prov.get("api_keys").and_then(Value::as_object) {
        let mut clean_keys = Map::new();
        for (k, v) in keys {
            let kt = k.trim();
            if !kt.is_empty()
                && let Some(vs) = clean_opt_string(Some(v))
            {
                clean_keys.insert(kt.to_owned(), Value::String(vs));
            }
        }
        if !clean_keys.is_empty() {
            out.insert("api_keys".to_owned(), Value::Object(clean_keys));
        }
    }

    if let Some(timings) = prov.get("timings").and_then(Value::as_object) {
        let mut clean_t = Map::new();
        for field in [
            "ssh_wait",
            "creation_backoff_min",
            "creation_backoff_max",
            "machine_check_interval",
        ] {
            if let Some(v) = parse_optional_u64_value(timings.get(field)) {
                clean_t.insert(field.to_owned(), v);
            }
        }
        if !clean_t.is_empty() {
            out.insert("timings".to_owned(), Value::Object(clean_t));
        }
    }

    if let Some(reuse) = prov.get("reuse").and_then(Value::as_object)
        && let (Some(attempts), Some(max_age)) = (
            parse_optional_u64(reuse.get("attempts")),
            clean_opt_string(reuse.get("max_age")),
        )
    {
        out.insert(
            "reuse".to_owned(),
            json!({ "attempts": attempts, "max_age": max_age }),
        );
    }

    Some(Value::Object(out))
}

/// Builds the strict `WorkerFromYaml` JSON payload for `PUT /api/configuration/entities/worker/:name`.
///
/// Guarantees:
/// - Only valid snake_case keys for the active `kind` (`local`, `ssh`, `cloudflare`) are emitted.
/// - `paused` is omitted when `false` and only emitted as `true` when paused.
/// - Unset/empty optional fields (`port`, `identity_file`, `min_free_disk_gib`, `container`,
///   `gateway`, `provisioner.timings`, `provisioner.api_keys`, `llm_providers`, etc.) are omitted
///   so strict `onExcessProperty: "error"` validation accepts the payload.
pub(crate) fn build_worker_json(form: &Value, name: &str) -> Value {
    let raw_kind = form
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("local");
    let kind = match raw_kind {
        "ssh" | "cloudflare" | "local" => raw_kind,
        _ => "local",
    };

    let max_attempts = parse_optional_u64_value(form.get("max_concurrent_attempts"))
        .unwrap_or_else(|| json!(1));
    let paused = form
        .get("paused")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let mut out = Map::new();
    out.insert("name".to_owned(), Value::String(name.trim().to_owned()));
    out.insert("kind".to_owned(), Value::String(kind.to_owned()));
    out.insert("max_concurrent_attempts".to_owned(), max_attempts);
    if paused {
        out.insert("paused".to_owned(), Value::Bool(true));
    }

    match kind {
        "local" => {}
        "ssh" => {
            out.insert(
                "root".to_owned(),
                Value::String(clean_opt_string(form.get("root")).unwrap_or_default()),
            );
            insert_opt_str(&mut out, "identity_file", form);
            insert_opt_u64(&mut out, "min_free_disk_gib", form);

            let provisioner = form.get("provisioner").and_then(build_provisioner_json);
            if let Some(prov_val) = provisioner {
                out.insert("provisioner".to_owned(), prov_val);
            } else {
                out.insert(
                    "destination".to_owned(),
                    Value::String(clean_opt_string(form.get("destination")).unwrap_or_default()),
                );
                insert_opt_u64(&mut out, "port", form);
                if form.get("gateway").is_some_and(Value::is_object)
                    && let Some(gw_addr) =
                        clean_opt_string(get_path(form, &["tailnet", "gateway_address"]))
                {
                    out.insert(
                        "tailnet".to_owned(),
                        json!({ "gateway_address": gw_addr }),
                    );
                }
            }

            if let Some(container) = form.get("container").and_then(Value::as_object) {
                let mut clean_c = Map::new();
                if let Some(img) = clean_opt_string(container.get("image")) {
                    clean_c.insert("image".to_owned(), Value::String(img));
                }
                if let Some(cpus) = parse_optional_f64_value(container.get("cpus")) {
                    clean_c.insert("cpus".to_owned(), cpus);
                }
                for key in ["memory_mib", "pids", "shm_size_mib", "tmpfs_size_mib"] {
                    if let Some(v) = parse_optional_u64_value(container.get(key)) {
                        clean_c.insert(key.to_owned(), v);
                    }
                }
                if !clean_c.is_empty() {
                    out.insert("container".to_owned(), Value::Object(clean_c));
                }
            }

            if let Some(gw) = form.get("gateway").and_then(Value::as_object) {
                let mut clean_gw = Map::new();
                clean_gw.insert(
                    "domain".to_owned(),
                    Value::String(clean_opt_string(gw.get("domain")).unwrap_or_default()),
                );
                clean_gw.insert(
                    "destination".to_owned(),
                    Value::String(clean_opt_string(gw.get("destination")).unwrap_or_default()),
                );
                if let Some(port) = parse_optional_u64_value(gw.get("admin_port")) {
                    clean_gw.insert("admin_port".to_owned(), port);
                }
                clean_gw.insert(
                    "admin_token_env".to_owned(),
                    Value::String(clean_opt_string(gw.get("admin_token_env")).unwrap_or_default()),
                );
                if let Some(arr) = gw.get("llm_providers").and_then(Value::as_array) {
                    let mut seen: HashSet<String> = HashSet::new();
                    let list: Vec<Value> = arr
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && seen.insert((*s).to_owned()))
                        .map(|s| Value::String(s.to_owned()))
                        .collect();
                    if !list.is_empty() {
                        clean_gw.insert("llm_providers".to_owned(), Value::Array(list));
                    }
                }
                out.insert("gateway".to_owned(), Value::Object(clean_gw));
            }
        }
        "cloudflare" => {
            out.insert(
                "worker_url".to_owned(),
                Value::String(clean_opt_string(form.get("worker_url")).unwrap_or_default()),
            );
            out.insert(
                "access_client_id_env".to_owned(),
                Value::String(
                    clean_opt_string(form.get("access_client_id_env")).unwrap_or_default(),
                ),
            );
            out.insert(
                "access_client_secret_env".to_owned(),
                Value::String(
                    clean_opt_string(form.get("access_client_secret_env")).unwrap_or_default(),
                ),
            );
            out.insert(
                "image".to_owned(),
                Value::String(clean_opt_string(form.get("image")).unwrap_or_default()),
            );
            if let Some(itype) = clean_opt_string(form.get("instance_type"))
                && CLOUDFLARE_INSTANCE_TYPES.contains(&itype.as_str())
            {
                out.insert("instance_type".to_owned(), Value::String(itype));
            }
            if let Some(arr) = form.get("llm_providers").and_then(Value::as_array) {
                let mut seen: HashSet<String> = HashSet::new();
                let mut clean_list = Vec::new();
                for item in arr {
                    if let (Some(prov), Some(env_var)) = (
                        clean_opt_string(item.get("provider")),
                        clean_opt_string(item.get("api_key_env")),
                    ) && seen.insert(prov.clone())
                    {
                        clean_list.push(json!({
                            "provider": prov,
                            "api_key_env": env_var
                        }));
                    }
                }
                if !clean_list.is_empty() {
                    out.insert("llm_providers".to_owned(), Value::Array(clean_list));
                }
            }
        }
        _ => {}
    }

    Value::Object(out)
}
