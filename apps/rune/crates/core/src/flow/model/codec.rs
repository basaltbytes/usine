//! Form JSON decoder and encoder for [`FlowLoop`] matching Effect's `LoopFile` JSON codec.

use serde_json::{Map, Value, json};

use super::{
    FlowCi, FlowLabels, FlowLoop, FlowOutcome, FlowSelector, FlowStream, LabelChange, short_name,
};

/// Parses a stored loop's form JSON into a [`FlowLoop`].
///
/// Decodes Effect's five `Schema.Option` fields (`selector`, `ci`, `check`, `labels`, `priority`)
/// encoded as `{ "_tag": "None" }` or `{ "_tag": "Some", "value": ... }`, and validates required
/// loop invariants (valid trigger stream, non-blank prompt, non-empty agent).
pub fn read_flow_loop(id: &str, value: &Value) -> Result<FlowLoop, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "Expected a JSON object for loop entity".to_owned())?;

    let resolved_id = obj
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(id)
        .to_owned();
    if resolved_id.is_empty() {
        return Err("Expected a non-empty loop identifier".to_owned());
    }

    let trigger = obj
        .get("trigger")
        .and_then(Value::as_object)
        .ok_or_else(|| "Missing `trigger` object".to_owned())?;
    let on_str = trigger
        .get("on")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing `trigger.on` stream".to_owned())?;
    let stream = FlowStream::from_wire(on_str)
        .ok_or_else(|| format!("Unsupported trigger stream `{on_str}`"))?;

    let condition = match trigger.get("if") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
        Some(Value::String(_)) => {
            return Err("Expected a non-blank `trigger.if` expression".to_owned());
        }
        Some(_) => return Err("Expected a string for `trigger.if`".to_owned()),
    };
    let label = read_optional_string_vec(trigger.get("label"), "trigger.label")?;
    let without = read_optional_string_vec(trigger.get("without"), "trigger.without")?;
    let trigger_settings = trigger.get("settings").and_then(Value::as_object);
    let cron = match trigger
        .get("cron")
        .or_else(|| trigger_settings.and_then(|s| s.get("cron")))
    {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return Err("Expected a string for `trigger.cron`".to_owned()),
    };
    let time_zone = match trigger
        .get("tz")
        .or_else(|| trigger_settings.and_then(|s| s.get("tz")))
    {
        None | Some(Value::Null) => (stream == FlowStream::Schedule).then(|| "UTC".to_owned()),
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return Err("Expected a string for `trigger.tz`".to_owned()),
    };

    if stream.is_item_stream() && condition.is_none() && label.is_empty() {
        return Err(
            "Expected an `if` condition or a `label`, so that the trigger doesn't match every item"
                .to_owned(),
        );
    }
    if stream == FlowStream::Schedule && (condition.is_none() || cron.is_none()) {
        return Err("Schedule trigger requires both `if` and `cron`".to_owned());
    }

    let selector = match decode_effect_option(obj.get("selector"), "selector")? {
        None => None,
        Some(inner) => {
            let sel_obj = inner
                .as_object()
                .ok_or_else(|| "Expected an object for `selector`".to_owned())?;
            let repos = match sel_obj.get("repos") {
                None | Some(Value::Null) => None,
                Some(v) => Some(read_string_vec(v, "selector.repos")?),
            };
            let tags = match sel_obj.get("tags") {
                None | Some(Value::Null) => None,
                Some(v) => Some(read_string_vec(v, "selector.tags")?),
            };
            Some(FlowSelector { repos, tags })
        }
    };

    let item = match obj.get("item") {
        None => None,
        Some(Value::String(mode)) if matches!(mode.as_str(), "exclusive" | "shared") => {
            stream.is_item_stream().then(|| mode.clone())
        }
        Some(_) => return Err("Expected exclusive or shared for `item`".to_owned()),
    };

    let approval = match obj.get("approval") {
        None | Some(Value::Null) => "none".to_owned(),
        Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
        Some(_) => return Err("Expected a non-empty string for `approval`".to_owned()),
    };

    let max_cycles = match obj.get("maxCycles") {
        None | Some(Value::Null) => 3,
        Some(v) => v
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or_else(|| "Expected a positive integer for `maxCycles`".to_owned())?,
    };

    let ci = match decode_effect_option(obj.get("ci"), "ci")? {
        None => None,
        Some(inner) => {
            let ci_obj = inner
                .as_object()
                .ok_or_else(|| "Expected an object for `ci`".to_owned())?;
            let fix_loop = ci_obj
                .get("fixLoop")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "Expected a non-empty string for `ci.fixLoop`".to_owned())?
                .to_owned();
            let timeout_seconds = ci_obj
                .get("timeoutSeconds")
                .and_then(Value::as_u64)
                .filter(|n| *n > 0)
                .ok_or_else(|| "Expected a positive integer for `ci.timeoutSeconds`".to_owned())?;
            Some(FlowCi {
                fix_loop,
                timeout_seconds,
            })
        }
    };

    let check = match decode_effect_option(obj.get("check"), "check")? {
        None => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
        Some(_) => return Err("Expected a non-empty string for `check`".to_owned()),
    };

    let labels = match decode_effect_option(obj.get("labels"), "labels")? {
        None => None,
        Some(inner) => Some(read_flow_labels(inner)?),
    };

    let has_top_level_outcomes = obj
        .get("outcomes")
        .and_then(Value::as_object)
        .is_some_and(|map| map.get("_tag").and_then(Value::as_str) != Some("None"));

    let permissions = match obj.get("permissions") {
        None | Some(Value::Null) => "write".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(_) => return Err("Expected a string for `permissions`".to_owned()),
    };

    let priority = decode_effect_option(obj.get("priority"), "priority")?.cloned();

    let step = match obj.get("step") {
        None | Some(Value::Null) => "run".to_owned(),
        Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
        Some(_) => return Err("Expected a non-empty string for `step`".to_owned()),
    };

    let agent = obj
        .get("agent")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "Expected a non-empty string for `agent`".to_owned())?
        .to_owned();

    let body = obj
        .get("body")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "Expected a non-blank Markdown prompt".to_owned())?
        .to_owned();

    Ok(FlowLoop {
        short_name: short_name(&resolved_id).to_owned(),
        id: resolved_id,
        stream,
        item,
        label,
        without,
        condition,
        cron,
        time_zone,
        selector,
        approval,
        max_cycles,
        ci,
        check,
        labels,
        has_top_level_outcomes,
        permissions,
        priority,
        step,
        agent,
        body,
        raw: value.clone(),
    })
}

/// Serializes all fields of `flow` back into form JSON, preserving unknown keys from `flow.raw`.
///
/// Encodes the five `Schema.Option` fields with `{ "_tag": "None" }` / `{ "_tag": "Some", "value": ... }`
/// and omits empty optional keys (`label`, `without`, `if`, `onStart`, `onQuestion`, `onBlocked`,
/// `onGreen`, `pullRequest`, `outcomes`).
pub fn write_flow_loop(flow: &FlowLoop) -> Value {
    let mut map = flow.raw.as_object().cloned().unwrap_or_default();
    map.insert("name".to_owned(), Value::String(flow.id.clone()));

    let mut trigger = map
        .get("trigger")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let prev_on = trigger
        .get("on")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    trigger.remove("on");
    trigger.remove("if");
    trigger.remove("label");
    trigger.remove("without");
    trigger.remove("cron");
    trigger.remove("tz");

    trigger.insert(
        "on".to_owned(),
        Value::String(flow.stream.wire_for_existing(prev_on.as_deref())),
    );
    match flow.stream {
        FlowStream::Schedule => {
            trigger.insert(
                "if".to_owned(),
                Value::String(flow.condition.clone().unwrap_or_else(|| "true".to_owned())),
            );
            trigger.insert(
                "cron".to_owned(),
                Value::String(flow.cron.clone().unwrap_or_else(|| "0 9 * * *".to_owned())),
            );
            trigger.insert(
                "tz".to_owned(),
                Value::String(flow.time_zone.clone().unwrap_or_else(|| "UTC".to_owned())),
            );
        }
        FlowStream::Issue | FlowStream::Pr => {
            if let Some(cond) = flow.condition.as_ref().filter(|s| !s.trim().is_empty()) {
                trigger.insert("if".to_owned(), Value::String(cond.clone()));
            }
            if !flow.label.is_empty() {
                trigger.insert("label".to_owned(), string_array_json(&flow.label));
            }
            if !flow.without.is_empty() {
                trigger.insert("without".to_owned(), string_array_json(&flow.without));
            }
        }
    }
    map.insert("trigger".to_owned(), Value::Object(trigger));

    let selector_val = match flow.selector.as_ref().filter(|sel| !sel.is_empty()) {
        None => effect_none(),
        Some(sel) => {
            let mut sel_map = Map::new();
            if let Some(repos) = sel.repos.as_ref().filter(|r| !r.is_empty()) {
                sel_map.insert("repos".to_owned(), string_array_json(repos));
            }
            if let Some(tags) = sel.tags.as_ref().filter(|t| !t.is_empty()) {
                sel_map.insert("tags".to_owned(), string_array_json(tags));
            }
            effect_some(Value::Object(sel_map))
        }
    };
    map.insert("selector".to_owned(), selector_val);

    write_item_access(&mut map, flow);
    map.insert("approval".to_owned(), Value::String(flow.approval.clone()));
    map.insert("maxCycles".to_owned(), Value::from(flow.max_cycles));

    let ci_val = match &flow.ci {
        None => effect_none(),
        Some(ci) => effect_some(json!({
            "fixLoop": ci.fix_loop,
            "timeoutSeconds": ci.timeout_seconds,
        })),
    };
    map.insert("ci".to_owned(), ci_val);

    let check_val = match &flow.check {
        None => effect_none(),
        Some(check) => effect_some(Value::String(check.clone())),
    };
    map.insert("check".to_owned(), check_val);

    let raw_labels_was_none = is_raw_labels_none(&flow.raw);
    map.insert(
        "labels".to_owned(),
        encode_labels_option(
            flow.labels.as_ref(),
            raw_labels_was_none,
            flow.stream == FlowStream::Issue,
        ),
    );

    map.insert(
        "permissions".to_owned(),
        Value::String(flow.permissions.clone()),
    );

    let priority_val = match &flow.priority {
        None => effect_none(),
        Some(val) => effect_some(val.clone()),
    };
    map.insert("priority".to_owned(), priority_val);

    map.insert("step".to_owned(), Value::String(flow.step.clone()));
    map.insert("agent".to_owned(), Value::String(flow.agent.clone()));
    map.insert("body".to_owned(), Value::String(flow.body.clone()));

    Value::Object(map)
}

/// Writes only trigger labels (`trigger.label`, `trigger.without`), `labels`, and any updated
/// `effects` from `flow` onto `base`, leaving every other field (including temporarily invalid
/// drafts like an empty `body`) intact.
pub fn write_flow_loop_labels(base: &Value, flow: &FlowLoop) -> Value {
    write_flow_loop_labels_with_baseline(base, base, flow, true)
}

/// Like [`write_flow_loop_labels`], but checks `stored_baseline` to decide whether an emptied
/// `labels` block should collapse back to `{ "_tag": "None" }` and syncs `effects` only when
/// `sync_effects` is `true`.
pub fn write_flow_loop_labels_with_baseline(
    base: &Value,
    stored_baseline: &Value,
    flow: &FlowLoop,
    sync_effects: bool,
) -> Value {
    let mut map = base.as_object().cloned().unwrap_or_default();
    let mut trigger = map
        .get("trigger")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    trigger.remove("label");
    trigger.remove("without");
    if !flow.label.is_empty() {
        trigger.insert("label".to_owned(), string_array_json(&flow.label));
    }
    if !flow.without.is_empty() {
        trigger.insert("without".to_owned(), string_array_json(&flow.without));
    }
    map.insert("trigger".to_owned(), Value::Object(trigger));

    let base_labels_was_none = is_raw_labels_none(stored_baseline);
    map.insert(
        "labels".to_owned(),
        encode_labels_option(
            flow.labels.as_ref(),
            base_labels_was_none,
            flow.stream == FlowStream::Issue,
        ),
    );
    if sync_effects {
        match flow.raw.get("effects") {
            Some(effects) => {
                map.insert("effects".to_owned(), effects.clone());
            }
            None => {
                map.remove("effects");
            }
        }
    }
    Value::Object(map)
}

fn write_item_access(map: &mut Map<String, Value>, flow: &FlowLoop) {
    if flow.stream.is_item_stream()
        && let Some(mode) = &flow.item
    {
        map.insert("item".to_owned(), Value::String(mode.clone()));
    } else {
        map.remove("item");
    }
}

/// Patches only fields that changed between `prev` and `next` onto `base_value`, preserving any
/// unrelated temporarily invalid draft fields (such as a blank prompt or condition).
pub fn patch_flow_loop_value(
    base_value: &Value,
    stored_baseline: &Value,
    prev: &FlowLoop,
    next: &FlowLoop,
) -> Value {
    let mut map = base_value.as_object().cloned().unwrap_or_default();
    let trigger_changed = prev.stream != next.stream
        || prev.label != next.label
        || prev.without != next.without
        || prev.condition != next.condition
        || prev.cron != next.cron
        || prev.time_zone != next.time_zone;
    if trigger_changed {
        let mut trigger = map
            .get("trigger")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if prev.stream != next.stream {
            let prev_on = trigger
                .get("on")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            trigger.insert(
                "on".to_owned(),
                Value::String(next.stream.wire_for_existing(prev_on.as_deref())),
            );
            if next.stream == FlowStream::Schedule {
                trigger.remove("label");
                trigger.remove("without");
                trigger.insert(
                    "if".to_owned(),
                    Value::String(next.condition.clone().unwrap_or_else(|| "true".to_owned())),
                );
                trigger.insert(
                    "cron".to_owned(),
                    Value::String(next.cron.clone().unwrap_or_else(|| "0 9 * * *".to_owned())),
                );
                trigger.insert(
                    "tz".to_owned(),
                    Value::String(next.time_zone.clone().unwrap_or_else(|| "UTC".to_owned())),
                );
            } else {
                trigger.remove("cron");
                trigger.remove("tz");
            }
        }
        if next.stream != FlowStream::Schedule {
            if prev.label != next.label {
                trigger.remove("label");
                if !next.label.is_empty() {
                    trigger.insert("label".to_owned(), string_array_json(&next.label));
                }
            }
            if prev.without != next.without {
                trigger.remove("without");
                if !next.without.is_empty() {
                    trigger.insert("without".to_owned(), string_array_json(&next.without));
                }
            }
            if prev.condition != next.condition {
                trigger.remove("if");
                if let Some(cond) = next.condition.as_ref().filter(|s| !s.trim().is_empty()) {
                    trigger.insert("if".to_owned(), Value::String(cond.clone()));
                }
            }
        } else {
            if prev.condition != next.condition {
                trigger.insert(
                    "if".to_owned(),
                    Value::String(next.condition.clone().unwrap_or_else(|| "true".to_owned())),
                );
            }
            if prev.cron != next.cron {
                trigger.insert(
                    "cron".to_owned(),
                    Value::String(next.cron.clone().unwrap_or_else(|| "0 9 * * *".to_owned())),
                );
            }
            if prev.time_zone != next.time_zone {
                trigger.insert(
                    "tz".to_owned(),
                    Value::String(next.time_zone.clone().unwrap_or_else(|| "UTC".to_owned())),
                );
            }
        }
        map.insert("trigger".to_owned(), Value::Object(trigger));
    }

    if prev.selector != next.selector {
        let selector_val = match next.selector.as_ref().filter(|sel| !sel.is_empty()) {
            None => effect_none(),
            Some(sel) => {
                let mut sel_map = Map::new();
                if let Some(repos) = sel.repos.as_ref().filter(|r| !r.is_empty()) {
                    sel_map.insert("repos".to_owned(), string_array_json(repos));
                }
                if let Some(tags) = sel.tags.as_ref().filter(|t| !t.is_empty()) {
                    sel_map.insert("tags".to_owned(), string_array_json(tags));
                }
                effect_some(Value::Object(sel_map))
            }
        };
        map.insert("selector".to_owned(), selector_val);
    }

    if prev.item != next.item || prev.stream != next.stream {
        write_item_access(&mut map, next);
    }
    if prev.approval != next.approval {
        map.insert("approval".to_owned(), Value::String(next.approval.clone()));
    }
    if prev.max_cycles != next.max_cycles {
        map.insert("maxCycles".to_owned(), Value::from(next.max_cycles));
    }
    if prev.ci != next.ci {
        let ci_val = match &next.ci {
            None => effect_none(),
            Some(ci) => effect_some(json!({
                "fixLoop": ci.fix_loop,
                "timeoutSeconds": ci.timeout_seconds,
            })),
        };
        map.insert("ci".to_owned(), ci_val);
    }
    if prev.check != next.check {
        let check_val = match &next.check {
            None => effect_none(),
            Some(check) => effect_some(Value::String(check.clone())),
        };
        map.insert("check".to_owned(), check_val);
    }
    if prev.labels != next.labels || prev.stream != next.stream {
        let base_labels_was_none = is_raw_labels_none(stored_baseline);
        map.insert(
            "labels".to_owned(),
            encode_labels_option(
                next.labels.as_ref(),
                base_labels_was_none,
                next.stream == FlowStream::Issue,
            ),
        );
    }
    if prev.permissions != next.permissions {
        map.insert(
            "permissions".to_owned(),
            Value::String(next.permissions.clone()),
        );
    }
    if prev.priority != next.priority {
        let priority_val = match &next.priority {
            None => effect_none(),
            Some(val) => effect_some(val.clone()),
        };
        map.insert("priority".to_owned(), priority_val);
    }
    if prev.step != next.step {
        map.insert("step".to_owned(), Value::String(next.step.clone()));
    }
    if prev.agent != next.agent {
        map.insert("agent".to_owned(), Value::String(next.agent.clone()));
    }
    if prev.body != next.body {
        map.insert("body".to_owned(), Value::String(next.body.clone()));
    }
    if prev.raw.get("effects") != next.raw.get("effects") {
        match next.raw.get("effects") {
            Some(effects) => {
                map.insert("effects".to_owned(), effects.clone());
            }
            None => {
                map.remove("effects");
            }
        }
    }

    Value::Object(map)
}

fn effect_none() -> Value {
    json!({ "_tag": "None" })
}

fn effect_some(value: Value) -> Value {
    json!({ "_tag": "Some", "value": value })
}

fn decode_effect_option<'a>(
    value: Option<&'a Value>,
    field: &str,
) -> Result<Option<&'a Value>, String> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(map)) => match map.get("_tag").and_then(Value::as_str) {
            Some("None") => Ok(None),
            Some("Some") => map
                .get("value")
                .map(Some)
                .ok_or_else(|| format!("Option field `{field}` has `_tag: Some` without `value`")),
            _ => Err(format!(
                "Expected Effect Option object `{{ _tag: \"None\" | \"Some\" }}` for `{field}`"
            )),
        },
        Some(_) => Err(format!("Expected Option object for `{field}`")),
    }
}

fn read_optional_string_vec(value: Option<&Value>, field: &str) -> Result<Vec<String>, String> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(v) => read_string_vec(v, field),
    }
}

fn read_string_vec(value: &Value, field: &str) -> Result<Vec<String>, String> {
    let arr = value
        .as_array()
        .ok_or_else(|| format!("Expected array of strings for `{field}`"))?;
    arr.iter()
        .map(|entry| {
            entry
                .as_str()
                .map(ToOwned::to_owned)
                .ok_or_else(|| format!("Expected string element in `{field}`"))
        })
        .collect()
}

fn read_label_change(value: &Value, field: &str) -> Result<LabelChange, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| format!("Expected label change object for `{field}`"))?;
    Ok(LabelChange {
        add: read_optional_string_vec(obj.get("add"), &format!("{field}.add"))?,
        remove: read_optional_string_vec(obj.get("remove"), &format!("{field}.remove"))?,
    })
}

fn read_flow_labels(value: &Value) -> Result<FlowLabels, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "Expected object for `labels`".to_owned())?;

    let on_start = match obj.get("onStart") {
        None | Some(Value::Null) => None,
        Some(v) => Some(read_label_change(v, "labels.onStart")?),
    };
    let on_question = match obj.get("onQuestion") {
        None | Some(Value::Null) => None,
        Some(v) => Some(read_label_change(v, "labels.onQuestion")?),
    };
    let on_blocked = match obj.get("onBlocked") {
        None | Some(Value::Null) => None,
        Some(v) => Some(read_label_change(v, "labels.onBlocked")?),
    };

    let (on_green, on_green_pr) = match obj.get("onGreen") {
        None | Some(Value::Null) => (None, None),
        Some(v) => {
            let green_obj = v
                .as_object()
                .ok_or_else(|| "Expected object for `labels.onGreen`".to_owned())?;
            let green = read_label_change(v, "labels.onGreen")?;
            let green_pr = match green_obj.get("pullRequest") {
                None | Some(Value::Null) => None,
                Some(pr_val) => Some(read_label_change(pr_val, "labels.onGreen.pullRequest")?),
            };
            (Some(green), green_pr)
        }
    };

    let mut outcomes = Vec::new();
    if let Some(outcomes_val) = obj.get("outcomes")
        && !outcomes_val.is_null()
    {
        let outcomes_obj = outcomes_val
            .as_object()
            .ok_or_else(|| "Expected map object for `labels.outcomes`".to_owned())?;
        for (name, entry) in outcomes_obj {
            let entry_obj = entry
                .as_object()
                .ok_or_else(|| format!("Expected object for `labels.outcomes.{name}`"))?;
            let when = entry_obj
                .get("when")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("Missing `when` text for outcome `{name}`"))?
                .to_owned();
            let add = read_optional_string_vec(
                entry_obj.get("add"),
                &format!("labels.outcomes.{name}.add"),
            )?;
            let remove = read_optional_string_vec(
                entry_obj.get("remove"),
                &format!("labels.outcomes.{name}.remove"),
            )?;
            let charge = entry_obj
                .get("charge")
                .map(|value| {
                    value.as_bool().ok_or_else(|| {
                        format!("Expected boolean for `labels.outcomes.{name}.charge`")
                    })
                })
                .transpose()?;
            outcomes.push(FlowOutcome {
                charge,
                name: name.clone(),
                when,
                add,
                remove,
            });
        }
    }

    Ok(FlowLabels {
        on_start,
        on_question,
        on_blocked,
        on_green,
        on_green_pr,
        outcomes,
    })
}

fn is_raw_labels_none(raw: &Value) -> bool {
    raw.get("labels")
        .and_then(|v| v.get("_tag"))
        .and_then(Value::as_str)
        .is_none_or(|tag| tag == "None")
}

fn encode_labels_option(labels: Option<&FlowLabels>, raw_was_none: bool, is_issue: bool) -> Value {
    match labels {
        None => effect_none(),
        Some(declared) if declared.is_empty() && raw_was_none => effect_none(),
        Some(declared) => effect_some(labels_to_json(declared, is_issue)),
    }
}

fn label_change_json(change: &LabelChange) -> Value {
    json!({
        "add": change.add,
        "remove": change.remove,
    })
}

fn labels_to_json(labels: &FlowLabels, is_issue: bool) -> Value {
    let mut map = Map::new();
    if let Some(change) = &labels.on_start {
        map.insert("onStart".to_owned(), label_change_json(change));
    }
    if let Some(change) = &labels.on_question {
        map.insert("onQuestion".to_owned(), label_change_json(change));
    }
    if let Some(change) = &labels.on_blocked {
        map.insert("onBlocked".to_owned(), label_change_json(change));
    }
    if let Some(green) = &labels.on_green {
        let mut green_map = Map::new();
        green_map.insert("add".to_owned(), string_array_json(&green.add));
        green_map.insert("remove".to_owned(), string_array_json(&green.remove));
        if is_issue && let Some(pr) = &labels.on_green_pr {
            green_map.insert("pullRequest".to_owned(), label_change_json(pr));
        }
        map.insert("onGreen".to_owned(), Value::Object(green_map));
    }
    if !labels.outcomes.is_empty() {
        let mut outcomes_map = Map::new();
        for outcome in &labels.outcomes {
            let mut entry = json!({
                "when": outcome.when,
                "add": outcome.add,
                "remove": outcome.remove,
            });
            if let Some(charge) = outcome.charge {
                entry["charge"] = Value::Bool(charge);
            }
            outcomes_map.insert(outcome.name.clone(), entry);
        }
        map.insert("outcomes".to_owned(), Value::Object(outcomes_map));
    }
    Value::Object(map)
}

fn string_array_json(items: &[String]) -> Value {
    Value::Array(items.iter().cloned().map(Value::String).collect())
}
