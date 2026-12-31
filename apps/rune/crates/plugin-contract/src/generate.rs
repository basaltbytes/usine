//! Turns `contract.json` and `ui.json` into the types for editors, the schema of `plugin.json`, and Rust names.

mod names;
mod schema;
mod types;

use std::collections::BTreeMap;
use std::error::Error;
use std::path::Path;

use serde::Deserialize;

/// `contract.json`, with the shapes of `ui.json` once [`Contract::read`] has both.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Contract {
    version: String,
    modules: Vec<ModuleSource>,
    globals: Vec<Global>,
    shapes: Vec<ShapeSource>,
    tones: Vec<String>,
    icons: Vec<String>,
    colors: Vec<String>,
    #[serde(rename = "textStyles")]
    text_styles: Vec<String>,
    roles: Vec<String>,
    slots: Vec<SlotSource>,
    manifest: Vec<ShapeSource>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ModuleSource {
    name: String,
    doc: Option<String>,
    functions: Vec<FunctionSource>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FunctionSource {
    name: String,
    /// The parameters and the result in TypeScript, as in `(id: string): boolean`.
    signature: String,
    doc: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Global {
    declaration: String,
    doc: Option<String>,
}

/// `ui.json`: the shapes that the nodes of `@usine/desktop/ui` take.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UiSource {
    /// The fields that several nodes share.
    groups: BTreeMap<String, Vec<FieldSource>>,
    shapes: Vec<ShapeSource<UiField>>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum UiField {
    Group(GroupSource),
    One(FieldSource),
}

/// Stands for every field of the group with this name.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct GroupSource {
    group: String,
}

#[derive(Debug, Deserialize)]
#[serde(try_from = "ShapeFields<F>", bound = "F: Deserialize<'de>")]
struct ShapeSource<F = FieldSource> {
    name: String,
    doc: Option<String>,
    content: Content<F>,
}

/// A shape as the files write it, with exactly one of `type`, `values`, and `fields`. Serde can't
/// refuse unknown names beside a flattened enum.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ShapeFields<F> {
    name: String,
    doc: Option<String>,
    r#type: Option<String>,
    values: Option<Values>,
    fields: Option<Vec<F>>,
}

impl<F> TryFrom<ShapeFields<F>> for ShapeSource<F> {
    type Error = String;

    fn try_from(shape: ShapeFields<F>) -> Result<Self, String> {
        let ShapeFields { name, doc, .. } = shape;
        let content = match (shape.r#type, shape.values, shape.fields) {
            (Some(text), None, None) => Content::Type(text),
            (None, Some(values), None) => Content::Values(values),
            (None, None, Some(fields)) => Content::Fields(fields),
            _ => return Err(format!("{name} needs one of type, values, and fields")),
        };
        Ok(Self { name, doc, content })
    }
}

#[derive(Debug)]
enum Content<F = FieldSource> {
    /// A type in TypeScript.
    Type(String),
    /// One of some words.
    Values(Values),
    Fields(Vec<F>),
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum Values {
    Words(Vec<String>),
    /// `tones`, `icons`, `colors`, `textStyles`, `roles`, or `slots`: that list of the contract.
    List(String),
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FieldSource {
    name: String,
    r#type: String,
    #[serde(default)]
    optional: bool,
    doc: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SlotSource {
    name: String,
    /// What a script's entry returns.
    shape: Option<String>,
    /// Why scripts can't use the slot.
    closed: Option<String>,
}

impl UiSource {
    /// The shapes with the fields of their groups.
    fn expand(self) -> Result<Vec<ShapeSource>, String> {
        let Self { groups, shapes } = self;
        let expand = |shape: ShapeSource<UiField>| {
            let ShapeSource { name, doc, content } = shape;
            let content = match content {
                Content::Type(text) => Content::Type(text),
                Content::Values(values) => Content::Values(values),
                Content::Fields(fields) => {
                    let mut all = Vec::new();
                    for field in fields {
                        match field {
                            UiField::One(field) => all.push(field),
                            UiField::Group(GroupSource { group }) => {
                                let group = groups.get(&group).ok_or_else(|| {
                                    format!("{name} uses the group {group}, which isn't there")
                                })?;
                                all.extend(group.iter().cloned());
                            }
                        }
                    }
                    Content::Fields(all)
                }
            };
            Ok(ShapeSource { name, doc, content })
        };
        shapes.into_iter().map(expand).collect()
    }
}

impl Contract {
    /// Reads the contract in `folder`.
    pub fn read(folder: &Path) -> Result<Self, Box<dyn Error>> {
        let text = |name: &str| std::fs::read_to_string(folder.join(name));
        let mut contract: Self = serde_json::from_str(&text("contract.json")?)?;
        let ui: UiSource = serde_json::from_str(&text("ui.json")?)?;
        contract.shapes.extend(ui.expand()?);
        Ok(contract)
    }

    fn words<'a>(&'a self, values: &'a Values) -> Result<Vec<&'a str>, String> {
        let list = match values {
            Values::Words(words) => words,
            Values::List(name) if name == "tones" => &self.tones,
            Values::List(name) if name == "icons" => &self.icons,
            Values::List(name) if name == "colors" => &self.colors,
            Values::List(name) if name == "textStyles" => &self.text_styles,
            Values::List(name) if name == "roles" => &self.roles,
            Values::List(name) if name == "slots" => {
                let open = self.slots.iter().filter(|slot| slot.shape.is_some());
                return Ok(open.map(|slot| slot.name.as_str()).collect());
            }
            Values::List(name) => return Err(format!("The contract has no list {name}")),
        };
        Ok(list.iter().map(String::as_str).collect())
    }
}

/// The path of each generated file in the crate, and what it holds.
pub fn files(contract: &Contract) -> Result<Vec<(&'static str, String)>, String> {
    Ok(vec![
        ("usine.d.ts", types::write(contract)?),
        ("usine.schema.json", schema::write(contract)?),
        ("src/generated.rs", names::write(contract)?),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a node that loses its properties without a word, because `ui.json` names a group that
    /// isn't there.
    #[test]
    fn a_contract_with_a_missing_group_is_not_read() {
        let own = Path::new(env!("CARGO_MANIFEST_DIR"));
        let folder = tempfile::tempdir().expect("a folder");
        let copy = |name: &str, change: &dyn Fn(String) -> String| {
            let text = std::fs::read_to_string(own.join(name)).expect(name);
            std::fs::write(folder.path().join(name), change(text)).expect(name);
        };
        copy("contract.json", &|text| text);
        copy("ui.json", &|text| text);
        Contract::read(folder.path()).expect("the contract of the app");

        copy("ui.json", &|text| {
            let mut ui: serde_json::Value = serde_json::from_str(&text).expect("JSON");
            let groups = ui["groups"].as_object_mut().expect("groups");
            groups.remove("identity").expect("the group");
            ui.to_string()
        });
        let error = Contract::read(folder.path()).expect_err("a group is missing");
        let words = "uses the group identity, which isn't there";
        assert!(error.to_string().ends_with(words), "{error}");
    }

    /// Catches a declaration in `ui.json` that the generated files leave out without a word.
    #[test]
    fn a_shape_with_what_nobody_reads_is_refused() {
        let expand = |shape: &str| {
            let text = format!(
                r#"{{ "groups": {{ "identity": [{{ "name": "key", "type": "string" }}] }},
                      "shapes": [{shape}] }}"#
            );
            let ui: UiSource = serde_json::from_str(&text).map_err(|error| error.to_string())?;
            ui.expand()
        };
        let with = |field: &str| expand(&format!(r#"{{ "name": "A", "fields": [{field}] }}"#));

        let shapes = with(r#"{ "group": "identity" }, { "name": "w", "type": "number" }"#);
        let shapes = shapes.expect("both forms");
        let Content::Fields(fields) = &shapes[0].content else {
            panic!("no fields");
        };
        let names: Vec<&str> = fields.iter().map(|field| field.name.as_str()).collect();
        assert_eq!(names, ["key", "w"]);

        for field in [
            r#"{ "group": "identity", "name": "leftout", "type": "string" }"#,
            r#"{ "group": "identity", "typo": "bad" }"#,
            r#"{ "group": "missing" }"#,
            r#"{ "name": "w", "type": "number", "typo": "bad" }"#,
        ] {
            assert!(with(field).is_err(), "{field}");
        }
        for shape in [
            r#"{ "name": "A", "type": "string", "typo": "bad" }"#,
            r#"{ "name": "A", "type": "string", "values": ["b"] }"#,
            r#"{ "name": "A" }"#,
        ] {
            assert!(expand(shape).is_err(), "{shape}");
        }
    }
}
