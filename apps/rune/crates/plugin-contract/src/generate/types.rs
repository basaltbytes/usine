//! `usine.d.ts`.

use super::{
    Content, Contract, FieldSource, FunctionSource, Listed, ShapeSource, mentions, sorted,
};

/// The words that TypeScript doesn't take as the name of a function.
const RESERVED: &[&str] = &[
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "else",
    "enum",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "function",
    "if",
    "implements",
    "import",
    "in",
    "instanceof",
    "interface",
    "let",
    "new",
    "null",
    "package",
    "private",
    "protected",
    "public",
    "return",
    "static",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "typeof",
    "var",
    "void",
    "while",
    "with",
    "yield",
];

const HEADER: &str = "\
// What scripts of the usine desktop app can import.
// Generated from contract.json, manifest.json, and ui.json of usine-rune-plugin-contract.
";

pub(super) fn write(contract: &Contract) -> Result<String, String> {
    let mut out = String::from(HEADER);
    for global in &contract.globals {
        out.push('\n');
        doc(&mut out, "", global.doc.as_deref());
        out.push_str(&format!("declare {}\n", global.declaration));
    }
    for (index, module) in contract.modules.iter().enumerate() {
        out.push('\n');
        doc(&mut out, "", module.doc.as_deref());
        out.push_str(&format!("declare module \"{}\" {{\n", module.name));
        if index == 0 {
            shapes(&mut out, contract)?;
        } else {
            imports(
                &mut out,
                contract,
                &contract.modules[0].name,
                &module.functions,
            );
        }
        functions(&mut out, &module.functions);
        out.push_str("}\n");
    }
    Ok(out)
}

fn doc(out: &mut String, indent: &str, text: Option<&str>) {
    if let Some(text) = text {
        out.push_str(&format!("{indent}/** {text} */\n"));
    }
}

fn shapes(out: &mut String, contract: &Contract) -> Result<(), String> {
    for shape in contract.own_shapes() {
        write_shape(out, contract, shape)?;
    }
    for (group, fields) in &contract.ui.groups {
        interface(out, &group_interface(group), fields);
        out.push('\n');
    }
    for shape in &contract.ui.shapes {
        write_shape(out, contract, shape)?;
    }
    Ok(())
}

fn write_shape<F: Listed>(
    out: &mut String,
    contract: &Contract,
    shape: &ShapeSource<F>,
) -> Result<(), String> {
    doc(out, "  ", shape.doc.as_deref());
    let name = &shape.name;
    match &shape.content {
        Content::Type(text) => out.push_str(&format!("  export type {name} = {text};\n")),
        Content::Values(values) => {
            let words = union(&contract.words(values)?, "    ");
            out.push_str(&format!("  export type {name} =\n{words};\n"));
        }
        Content::Fields(fields) => interface(out, name, fields),
    }
    out.push('\n');
    Ok(())
}

/// The interface of the group `size` is `SizeProps`.
pub(super) fn group_interface(group: &str) -> String {
    let mut letters = group.chars();
    let first = letters.next().map(|letter| letter.to_ascii_uppercase());
    let first = first.map(String::from).unwrap_or_default();
    format!("{first}{}Props", letters.as_str())
}

fn interface<F: Listed>(out: &mut String, name: &str, listed: &[F]) {
    let (fields, groups) = sorted(listed);
    let groups: Vec<String> = groups.into_iter().map(group_interface).collect();
    let extends = match groups.as_slice() {
        [] => String::new(),
        groups => format!(" extends {}", groups.join(", ")),
    };
    out.push_str(&format!("  export interface {name}{extends} {{\n"));
    for field in fields {
        write_field(out, field);
    }
    out.push_str("  }\n");
}

/// The type of one of `words`, with a line for each.
pub(super) fn union(words: &[&str], indent: &str) -> String {
    let words: Vec<String> = words
        .iter()
        .map(|word| format!("{indent}| \"{word}\""))
        .collect();
    words.join("\n")
}

fn write_field(out: &mut String, field: &FieldSource) {
    doc(out, "    ", field.doc.as_deref());
    let mark = if field.optional { "?" } else { "" };
    let name = &field.name;
    let name = if name.contains('.') {
        format!("{name:?}")
    } else {
        name.clone()
    };
    out.push_str(&format!("    {name}{mark}: {};\n", field.r#type));
}

/// The shapes that `functions` name, from the module that declares them.
fn imports(out: &mut String, contract: &Contract, from: &str, functions: &[FunctionSource]) {
    let is_used = |name: &str| {
        let mut signatures = functions.iter().map(|function| &function.signature);
        signatures.any(|signature| mentions(signature, name))
    };
    let used: Vec<&str> = contract
        .shapes
        .iter()
        .map(|shape| shape.name.as_str())
        .filter(|name| is_used(name))
        .collect();
    let used = used.join(", ");
    out.push_str(&format!("  import type {{ {used} }} from \"{from}\";\n\n"));
}

/// Writes a function with a reserved name under another one, and exports it with its own.
fn functions(out: &mut String, functions: &[FunctionSource]) {
    let mut renamed = Vec::new();
    let mut open: Option<&str> = None;
    for function in functions {
        let (group, name) = match function.name.split_once('.') {
            Some((group, name)) => (Some(group), name),
            None => (None, function.name.as_str()),
        };
        if open != group {
            if open.is_some() {
                out.push_str("  };\n");
            }
            if let Some(group) = group {
                out.push_str(&format!("  export const {group}: {{\n"));
            }
            open = group;
        }
        let (indent, declared) = match group {
            Some(_) => ("    ", name.to_owned()),
            None if RESERVED.contains(&name) => {
                renamed.push(format!("{name}_ as {name}"));
                ("  ", format!("function {name}_"))
            }
            None => ("  ", format!("export function {name}")),
        };
        doc(out, indent, function.doc.as_deref());
        out.push_str(&format!("{indent}{declared}{};\n", function.signature));
    }
    if open.is_some() {
        out.push_str("  };\n");
    }
    if !renamed.is_empty() {
        out.push_str(&format!("  export {{ {} }};\n", renamed.join(", ")));
    }
}
