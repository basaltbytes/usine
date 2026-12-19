use crate::api::types::ConfigurationCapabilitiesView;
use crate::flow::FlowStream;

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
