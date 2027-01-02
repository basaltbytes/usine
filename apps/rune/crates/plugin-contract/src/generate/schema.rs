//! `usine.schema.json`.

use serde_json::{Map, Value, json};

use super::{Content, Contract, ShapeSource, host_list};
use crate::{MAX_HOST_LENGTH, MAX_HOSTS, MAX_METHODS, METHODS};

/// The pattern of `HostPattern` in `packages/plugin/src/host.ts`.
const HOST_PATTERN: &str =
    r"^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$";

pub(super) fn write(contract: &Contract) -> Result<String, String> {
    let (root, parts) = contract
        .manifest
        .split_last()
        .ok_or("The contract has no manifest")?;
    let mut schema = Map::new();
    schema.insert(
        "$schema".into(),
        json!("https://json-schema.org/draft/2020-12/schema"),
    );
    schema.insert("title".into(), json!("A plugin of the usine desktop app"));
    schema.extend(object(contract, root)?);
    let mut defs = Map::new();
    for part in parts {
        defs.insert(part.name.clone(), Value::Object(object(contract, part)?));
    }
    schema.insert("$defs".into(), Value::Object(defs));
    let text = serde_json::to_string_pretty(&Value::Object(schema)).map_err(|e| e.to_string())?;
    Ok(text + "\n")
}

fn object(contract: &Contract, shape: &ShapeSource) -> Result<Map<String, Value>, String> {
    let Content::Fields(fields) = &shape.content else {
        return Err(format!("{} of the manifest needs fields", shape.name));
    };
    let mut schema = Map::new();
    if let Some(doc) = &shape.doc {
        schema.insert("description".into(), json!(doc));
    }
    schema.insert("type".into(), json!("object"));
    let required: Vec<&str> = fields
        .iter()
        .filter(|field| !field.optional)
        .map(|field| field.name.as_str())
        .collect();
    if !required.is_empty() {
        schema.insert("required".into(), json!(required));
    }
    let mut properties = Map::new();
    for field in fields {
        let mut property = match field.r#type.as_str() {
            "id" => json!({ "type": "string", "pattern": "^[a-z][a-z0-9-]*$" }),
            "text" => json!({ "type": "string", "minLength": 1 }),
            "position" => json!({ "type": "integer", "minimum": 0, "maximum": u16::MAX }),
            "icon" => json!({ "enum": contract.icons }),
            "host" => host(),
            "method[]" => json!({
                "type": "array",
                "minItems": 1,
                "maxItems": MAX_METHODS,
                "items": { "enum": METHODS },
            }),
            other => match (host_list(other), other.strip_suffix("[]")) {
                (Some(item), _) => json!({
                    "type": "array",
                    "maxItems": MAX_HOSTS,
                    "items": { "anyOf": [host(), reference(item)] },
                }),
                (None, Some(item)) => json!({ "type": "array", "items": reference(item) }),
                (None, None) => reference(other),
            },
        };
        if let (Some(doc), Some(property)) = (&field.doc, property.as_object_mut()) {
            property.insert("description".into(), json!(doc));
        }
        properties.insert(field.name.clone(), property);
    }
    schema.insert("properties".into(), Value::Object(properties));
    Ok(schema)
}

fn host() -> Value {
    json!({ "type": "string", "pattern": HOST_PATTERN, "maxLength": MAX_HOST_LENGTH })
}

fn reference(name: &str) -> Value {
    json!({ "$ref": format!("#/$defs/{name}") })
}
