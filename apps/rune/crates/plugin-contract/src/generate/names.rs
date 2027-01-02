//! `src/generated.rs` and `src/generated/shapes.rs`.

use super::{Content, Contract, FieldSource, ShapeSource, host_list};

const HEADER: &str = "//! Generated from `contract.json`, `manifest.json`, and `ui.json`. Run `cargo run -p usine-rune-plugin-contract -- --write`.\n\n";

pub(super) fn write(contract: &Contract) -> Result<String, String> {
    let mut out = HEADER.to_owned();
    out.push_str(
        "\
mod shapes;

use serde::Deserialize;

use crate::{Declaration, DeclaredField, Kind, Module, SlotUse};

pub use shapes::SHAPES;

",
    );
    out.push_str(&format!(
        "/// The version of the contract.\npub const VERSION: &str = {:?};\n\n",
        contract.version
    ));
    out.push_str("pub const MODULES: &[Module] = &[\n");
    for module in &contract.modules {
        let names: Vec<&str> = module.functions.iter().map(|f| f.name.as_str()).collect();
        out.push_str(&format!(
            "    Module {{ name: {:?}, functions: &{names:?} }},\n",
            module.name
        ));
    }
    out.push_str("];\n\n");
    for (name, words) in [
        ("TONES", &contract.tones),
        ("ICONS", &contract.icons),
        ("COLORS", &contract.colors),
        ("TEXT_STYLES", &contract.text_styles),
        ("ROLES", &contract.roles),
    ] {
        out.push_str(&format!("pub const {name}: &[&str] = &{words:?};\n\n"));
    }
    out.push_str("pub const SLOTS: &[(&str, SlotUse)] = &[\n");
    for slot in &contract.slots {
        let slot_use = match (&slot.shape, &slot.closed) {
            (Some(shape), None) => format!("Shape({shape:?})"),
            (None, Some(reason)) => format!("Closed({reason:?})"),
            _ => return Err(format!("{} needs either a shape or a reason", slot.name)),
        };
        out.push_str(&format!("    ({:?}, SlotUse::{slot_use}),\n", slot.name));
    }
    out.push_str("];\n");
    for shape in &contract.manifest {
        declaration(&mut out, shape)?;
    }
    Ok(out)
}

/// The fields of each shape. They take a file of their own, because they are most of the lines.
pub(super) fn shapes(contract: &Contract) -> String {
    let mut out = HEADER.to_owned();
    out.push_str("use crate::{Field, Shape};\n\npub const SHAPES: &[Shape] = &[\n");
    for shape in &contract.shapes {
        let Content::Fields(fields) = &shape.content else {
            continue;
        };
        out.push_str(&format!(
            "    Shape {{\n        name: {:?},\n        fields: &[\n",
            shape.name
        ));
        for FieldSource { name, optional, .. } in fields {
            out.push_str(&format!(
                "            Field {{ name: {name:?}, optional: {optional} }},\n"
            ));
        }
        out.push_str("        ],\n    },\n");
    }
    out.push_str("];\n");
    out
}

/// The type of an object of `plugin.json`, and the table that its check reads.
fn declaration(out: &mut String, shape: &ShapeSource) -> Result<(), String> {
    let name = &shape.name;
    let Content::Fields(fields) = &shape.content else {
        return Err(format!("{name} of the manifest needs fields"));
    };
    out.push('\n');
    if let Some(doc) = &shape.doc {
        out.push_str(&format!("/// {doc}\n"));
    }
    out.push_str("#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]\n");
    out.push_str(&format!("pub struct {name} {{\n"));
    for field in fields {
        if let Some(doc) = &field.doc {
            out.push_str(&format!("    /// {doc}\n"));
        }
        let rust_name = field.name.trim_start_matches('$').replace('.', "_");
        if rust_name != field.name {
            out.push_str(&format!("    #[serde(rename = {:?})]\n", field.name));
        }
        let (rust_type, defaults) = match (field.r#type.as_str(), field.optional) {
            ("id" | "text" | "icon" | "host", false) => ("String".to_owned(), false),
            ("id" | "text" | "icon" | "host", true) => ("Option<String>".to_owned(), false),
            ("position", false) => ("u16".to_owned(), false),
            ("position", true) => ("Option<u16>".to_owned(), false),
            ("method[]", optional) => ("Vec<String>".to_owned(), optional),
            (other, optional) => match host_list(other).or_else(|| other.strip_suffix("[]")) {
                Some(item) => (format!("Vec<{item}>"), optional),
                None => (other.to_owned(), optional),
            },
        };
        if defaults {
            out.push_str("    #[serde(default)]\n");
        }
        out.push_str(&format!("    pub {rust_name}: {rust_type},\n"));
    }
    out.push_str("}\n\n");
    out.push_str(&format!(
        "pub static {}: Declaration = Declaration {{\n    fields: &[\n",
        constant(name)
    ));
    for field in fields {
        let kind = match field.r#type.as_str() {
            "id" => "Id".to_owned(),
            "text" => "Text".to_owned(),
            "position" => "Position".to_owned(),
            "icon" => "Icon".to_owned(),
            "host" => "Host".to_owned(),
            "method[]" => "Methods".to_owned(),
            other => match (host_list(other), other.strip_suffix("[]")) {
                (Some(item), _) => format!("Hosts(&{})", constant(item)),
                (None, Some(item)) => format!("List(&{})", constant(item)),
                (None, None) => format!("Object(&{})", constant(other)),
            },
        };
        out.push_str(&format!(
            "        DeclaredField {{ name: {:?}, kind: Kind::{kind}, optional: {} }},\n",
            field.name, field.optional
        ));
    }
    out.push_str("    ],\n};\n");
    Ok(())
}

/// `EntryDeclaration` as `ENTRY_DECLARATION`.
fn constant(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_uppercase() && !out.is_empty() {
            out.push('_');
        }
        out.push(c.to_ascii_uppercase());
    }
    out
}
