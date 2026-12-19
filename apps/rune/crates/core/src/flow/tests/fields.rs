use crate::api::types::ConfigurationCapabilitiesView;
use crate::flow::{FlowStream, PayloadGroup, insert_payload_field, payload_groups};

// GET /capabilities from apps/server/test/configuration-http/configuration.test.ts
// (test.ping) and the issue payload subset from apps/web/src/lib/configuration/capabilities-json.ts.
fn capabilities() -> ConfigurationCapabilitiesView {
    serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/capabilities.json"
    ))
    .expect("configuration capabilities")
}

#[test]
fn stream_capabilities_decode_nullable_fields_and_list_types() {
    let caps = capabilities();
    let issue = FlowStream::Issue.capability(&caps).expect("github.issue");
    let environment = issue.environment.as_ref().expect("issue environment");
    let field = |name| {
        environment
            .types
            .iter()
            .flat_map(|ty| &ty.fields)
            .find(|f| f.name == name)
            .expect("field")
    };
    assert!(field("author").nullable);
    assert_eq!(field("nodes").type_name, "list<Label>");
}

#[test]
fn insertion_wraps_prompts_and_replaces_partial_cel_paths() {
    let (inserted, cursor) = insert_payload_field("Fix #", 5, "item.number", true);
    assert_eq!(inserted, "Fix #{{ item.number }}");
    assert_eq!(cursor, inserted.len());

    let (replaced, _) = insert_payload_field("item.la == true", 7, "item.labels.totalCount", false);
    assert_eq!(replaced, "item.labels.totalCount == true");
}

#[test]
fn issue_fields_group_nested_objects_and_index_list_members_in_server_order() {
    let caps = capabilities();
    let issue = FlowStream::Issue.capability(&caps).expect("github.issue");
    let groups = payload_groups(issue.environment.as_ref().expect("issue environment"));
    assert_eq!(
        groups
            .iter()
            .map(|g| g.heading.as_str())
            .collect::<Vec<_>>(),
        ["repo", "item", "item.author", "item.labels"]
    );
    assert_eq!(
        groups[0].fields,
        ["repo", "repo.name", "repo.owner", "repo.url"]
    );
    assert_eq!(
        groups[1].fields,
        [
            "item",
            "item.number",
            "item.title",
            "item.body",
            "item.url",
            "item.state",
            "item.labelEvents"
        ]
    );
    assert_eq!(groups[2].fields, ["item.author", "item.author.login"]);
    assert_eq!(
        groups[3].fields,
        [
            "item.labels",
            "item.labels.totalCount",
            "item.labels.nodes",
            "item.labels.nodes[0]",
            "item.labels.nodes[0].name"
        ]
    );
}

#[test]
fn recursive_object_fields_stop_at_the_first_reference_to_an_ancestor() {
    let environment = serde_json::from_value(serde_json::json!({
        "variables": [{"name": "item", "type": "Node"}],
        "types": [{"name": "Node", "fields": [
            {"name": "next", "type": "Node", "nullable": true}
        ]}]
    }))
    .expect("recursive stream environment");

    assert_eq!(
        payload_groups(&environment),
        [PayloadGroup {
            heading: "item".into(),
            fields: vec!["item".into(), "item.next".into()],
        }]
    );
}

#[test]
fn plugin_stream_lists_its_scalar_item_alongside_the_server_repo_context() {
    let caps = capabilities();
    let ping = FlowStream::Plugin("test.ping".into())
        .capability(&caps)
        .expect("test.ping");
    let groups = payload_groups(ping.environment.as_ref().expect("ping environment"));
    assert_eq!(
        groups[0].fields,
        ["repo", "repo.name", "repo.owner", "repo.url"]
    );
    assert_eq!(groups[1].fields, ["item"]);
}
