use serde_json::json;

use super::*;

/// Catches a started session whose notice loses an option of its brain, shows the value of one in
/// place of its label, or has an empty part for an effort that the agent doesn't set.
#[test]
fn a_started_session_names_the_label_of_each_option() {
    let detail = |options: Value| {
        let started = json!({
            "sequence": 1,
            "attemptId": "att-1",
            "receivedAt": "2027-01-01T08:00:00.000Z",
            "direction": "outbound",
            "payload": {
                "_tag": "SessionEvent",
                "event": {
                    "_tag": "SessionStarted",
                    "session": {
                        "_tag": "ChildSession",
                        "id": "child-1",
                        "parentId": "parent-1",
                        "agent": "developer",
                        "brain": { "harness": "harness-a", "model": "model-1", "options": options }
                    }
                }
            }
        });
        let started = serde_json::from_value(started).expect("a transcript event");
        let indexed = index_sessions(&[started], &[], &HashSet::new(), &HashSet::new());
        let entries =
            build_session_entries(&indexed.groups[0], &|harness: &str| harness.to_uppercase());
        match entries.as_slice() {
            [ProjectedEntry::Notice(notice)] => notice.detail.clone(),
            other => panic!("expected one notice, got {other:?}"),
        }
    };
    assert_eq!(detail(json!([])), "HARNESS-A · model-1");
    assert_eq!(
        detail(json!([
            { "id": "effort", "label": "Effort", "value": "xhigh", "valueLabel": "Extra high" },
            { "id": "fast", "label": "fast", "value": true, "valueLabel": "true" },
            { "id": "tier", "label": "tier", "value": "flex", "valueLabel": "flex" }
        ])),
        "HARNESS-A · model-1 · Extra high · true · flex"
    );
}
