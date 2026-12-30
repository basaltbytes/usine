//! Turns `contract.json` into the types for editors, the schema of `plugin.json`, and Rust names.

mod names;
mod schema;
mod types;

use serde::Deserialize;

/// `contract.json`.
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

#[derive(Debug, Deserialize)]
struct ShapeSource {
    name: String,
    doc: Option<String>,
    #[serde(flatten)]
    content: Content,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Content {
    /// A type in TypeScript.
    Type(String),
    /// One of some words.
    Values(Values),
    Fields(Vec<FieldSource>),
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum Values {
    Words(Vec<String>),
    /// `tones`, `icons`, `colors`, `textStyles`, `roles`, or `slots`: that list of the contract.
    List(String),
}

#[derive(Debug, Deserialize)]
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

impl Contract {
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
