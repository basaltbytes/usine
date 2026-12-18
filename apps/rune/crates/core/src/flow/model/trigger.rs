use serde_json::{Map, Value};

use super::{FlowLoop, FlowStream};

pub(super) fn write_backfill(trigger: &mut Map<String, Value>, flow: &FlowLoop) {
    trigger.remove("backfill");
    if flow.stream != FlowStream::Schedule
        && let Some(enabled) = flow.backfill
    {
        trigger.insert("backfill".into(), enabled.into());
    }
}

/// Keep half-written trigger fields when an unrelated control changes.
pub(super) fn patch(map: &mut Map<String, Value>, prev: &FlowLoop, next: &FlowLoop) {
    let Some(trigger) = map.get_mut("trigger").and_then(Value::as_object_mut) else {
        return;
    };
    let switching = prev.stream != next.stream;
    if switching {
        let wire = next.stream.wire_for_existing(trigger["on"].as_str());
        trigger.retain(|key, _| matches!(key.as_str(), "label" | "without" | "if" | "backfill"));
        trigger.insert("on".into(), wire.into());
    }
    if switching || prev.backfill != next.backfill {
        write_backfill(trigger, next);
    }
    if next.stream == FlowStream::Schedule {
        if switching {
            trigger.remove("label");
            trigger.remove("without");
        }
        for (key, before, after, default) in [
            ("if", &prev.condition, &next.condition, "true"),
            ("cron", &prev.cron, &next.cron, "0 9 * * *"),
            ("tz", &prev.time_zone, &next.time_zone, "UTC"),
        ] {
            if switching || before != after {
                trigger.insert(key.into(), after.as_deref().unwrap_or(default).into());
            }
        }
        return;
    }
    for (key, before, after) in [
        ("label", &prev.label, &next.label),
        ("without", &prev.without, &next.without),
    ] {
        if before != after {
            trigger.remove(key);
            if !after.is_empty() {
                trigger.insert(key.into(), Value::from(after.clone()));
            }
        }
    }
    if prev.condition != next.condition {
        trigger.remove("if");
        if let Some(condition) = next.condition.as_ref().filter(|s| !s.trim().is_empty()) {
            trigger.insert("if".into(), condition.clone().into());
        }
    }
}
