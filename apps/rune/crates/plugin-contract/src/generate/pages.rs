//! The reference pages of the docs site. Apart from headings and front matter, their text comes
//! from the contract.

use super::types::union;
use super::{
    Content, Contract, FieldSource, FunctionSource, GroupSource, ShapeSource, UiField, mentions,
};

pub(super) const MANIFEST: &str =
    "../../../docs/src/content/docs/reference/desktop-plugins/manifest.md";
pub(super) const FUNCTIONS: &str =
    "../../../docs/src/content/docs/reference/desktop-plugins/functions.md";
pub(super) const UI: &str = "../../../docs/src/content/docs/reference/desktop-plugins/ui.md";

const UI_MODULE: &str = "@usine/desktop/ui";

pub(super) fn manifest(contract: &Contract) -> Result<String, String> {
    let mut page = Page::new(
        "Desktop plugin manifest",
        "The fields of plugin.json, the slots of the window, and the names that desktop plugins can use.",
    );
    page.block("## Contract version");
    page.block(&code(&contract.version));
    page.block("## Fields");
    for shape in &contract.manifest {
        page.shape(contract, shape)?;
    }
    page.block("## Slots");
    let slots = contract.slots.iter().map(|slot| {
        let shape = slot.shape.as_deref().map(code);
        let shape = shape.unwrap_or_else(|| "Not available yet".to_owned());
        vec![code(&slot.name), shape]
    });
    page.table(&["Slot", "Shape"], slots);
    for (title, names) in [
        ("Icons", &contract.icons),
        ("Tones", &contract.tones),
        ("Colors", &contract.colors),
        ("Text styles", &contract.text_styles),
        ("Roles", &contract.roles),
    ] {
        page.block(&format!("## {title}"));
        let names: Vec<String> = names.iter().map(|name| code(name)).collect();
        page.block(&names.join(", "));
    }
    Ok(page.0)
}

pub(super) fn functions(contract: &Contract) -> Result<String, String> {
    let mut page = Page::new(
        "Desktop plugin functions",
        "The functions that init.js and desktop plugins can call, and the types of what they take and return.",
    );
    for module in &contract.modules {
        page.block(&format!("## {}", code(&module.name)));
        page.doc(module.doc.as_deref());
        for function in &module.functions {
            page.function(function);
        }
    }
    page.block("## Globals");
    for global in &contract.globals {
        page.block(&format!("### {}", code(&global.name)));
        page.typescript(&global.declaration);
        page.doc(global.doc.as_deref());
    }
    page.block("## Types");
    let used = used_shapes(contract);
    for shape in contract.own_shapes() {
        if used.contains(&shape.name.as_str()) {
            page.shape(contract, shape)?;
        }
    }
    Ok(page.0)
}

pub(super) fn ui(contract: &Contract) -> Result<String, String> {
    let mut page = Page::new(
        "Desktop plugin nodes",
        "The nodes of @usine/desktop/ui that draw a card or an inspector section, and their properties.",
    );
    let module = contract
        .modules
        .iter()
        .find(|module| module.name == UI_MODULE)
        .ok_or_else(|| format!("The contract has no module {UI_MODULE}"))?;
    page.doc(module.doc.as_deref());
    page.block("## Nodes");
    let (props, types): (Vec<_>, Vec<_>) = contract.ui.shapes.iter().partition(|shape| {
        let mut signatures = module.functions.iter().map(|function| &function.signature);
        shape.name.ends_with("Props") && signatures.any(|code| mentions(code, &shape.name))
    });
    for function in &module.functions {
        page.function(function);
        for shape in &props {
            if mentions(&function.signature, &shape.name) {
                page.content(contract, shape)?;
            }
        }
    }
    page.block("## Shared properties");
    for (group, fields) in &contract.ui.groups {
        page.group_heading(group)?;
        page.fields(fields);
    }
    page.block("## Types");
    for shape in types {
        page.shape(contract, shape)?;
    }
    Ok(page.0)
}

/// The names of the shapes that a signature takes or returns, and of those in their own types.
fn used_shapes(contract: &Contract) -> Vec<&str> {
    let functions = contract.modules.iter().flat_map(|module| &module.functions);
    let signatures = functions.map(|function| function.signature.as_str());
    let globals = contract.globals.iter();
    let declarations = globals.map(|global| global.declaration.as_str());
    let mut waiting: Vec<&str> = signatures.chain(declarations).collect();
    let mut used = Vec::new();
    while let Some(code) = waiting.pop() {
        for shape in &contract.shapes {
            let name = shape.name.as_str();
            if used.contains(&name) || !mentions(code, name) {
                continue;
            }
            used.push(name);
            match &shape.content {
                Content::Type(code) => waiting.push(code),
                Content::Values(_) => {}
                Content::Fields(fields) => {
                    waiting.extend(fields.iter().map(|field| field.r#type.as_str()));
                }
            }
        }
    }
    used
}

fn code(text: &str) -> String {
    format!("`{text}`")
}

/// A link to the section that [`Page::group_heading`] starts.
fn group_link(group: &str) -> String {
    format!("[{}](#{}-properties)", code(group), group.to_lowercase())
}

/// What a shape lists: a field, or a group that stands for several.
trait Listed {
    /// Adds itself to the one list or to the other.
    fn sort<'a>(&'a self, fields: &mut Vec<&'a FieldSource>, groups: &mut Vec<&'a str>);
}

impl Listed for FieldSource {
    fn sort<'a>(&'a self, fields: &mut Vec<&'a FieldSource>, _: &mut Vec<&'a str>) {
        fields.push(self);
    }
}

impl Listed for UiField {
    fn sort<'a>(&'a self, fields: &mut Vec<&'a FieldSource>, groups: &mut Vec<&'a str>) {
        match self {
            Self::One(field) => fields.push(field),
            Self::Group(GroupSource { group }) => groups.push(group),
        }
    }
}

/// A page in Markdown, with an empty line between its blocks.
struct Page(String);

impl Page {
    fn new(title: &str, description: &str) -> Self {
        let mut page = Self(format!(
            "---\ntitle: {title}\ndescription: {description}\n---\n"
        ));
        page.block(
            "This page is generated from `contract.json` and `ui.json` in `apps/rune/crates/plugin-contract`.",
        );
        page
    }

    fn block(&mut self, text: &str) {
        self.0.push_str(&format!("\n{text}\n"));
    }

    /// Starts the section of a group. The docs site derives the ID of a heading from its words in lower
    /// case, and numbers the ID when an earlier heading has it. Refuses a group whose ID would then
    /// differ from the one in [`group_link`].
    fn group_heading(&mut self, group: &str) -> Result<(), String> {
        let refuse = |why| Err(format!("The group {group} needs another name: {why}"));
        if !group.chars().all(|c| c.is_ascii_alphanumeric()) {
            return refuse("it can have only the letters A to Z and digits");
        }
        let words = format!("{group} properties");
        let mut headings = self.0.lines().filter(|line| line.starts_with('#'));
        if headings.any(|line| {
            let heading = line.trim_start_matches('#').replace('`', "");
            heading.trim().eq_ignore_ascii_case(&words)
        }) {
            return refuse("another heading has the same words");
        }
        self.block(&format!("### {} properties", code(group)));
        Ok(())
    }

    fn doc(&mut self, text: Option<&str>) {
        if let Some(text) = text {
            self.block(text);
        }
    }

    fn typescript(&mut self, text: &str) {
        self.block(&format!("```ts wrap\n{text}\n```"));
    }

    fn table(&mut self, columns: &[&str], rows: impl Iterator<Item = Vec<String>>) {
        let line = |cells: &[String]| format!("| {} |", cells.join(" | "));
        let columns: Vec<String> = columns.iter().map(|&column| column.to_owned()).collect();
        let mut lines = vec![line(&columns), line(&vec!["---".to_owned(); columns.len()])];
        lines.extend(rows.map(|cells| {
            // Also in code, a bar would start the next cell. A line break would end the row, and
            // Markdown shows one inside a paragraph as a space.
            let cell = |cell: &String| cell.replace('|', "\\|").replace(['\n', '\r'], " ");
            line(&cells.iter().map(cell).collect::<Vec<_>>())
        }));
        self.block(&lines.join("\n"));
    }

    fn function(&mut self, function: &FunctionSource) {
        let FunctionSource {
            name,
            signature,
            doc,
        } = function;
        self.block(&format!("### {}", code(name)));
        self.typescript(&format!("{name}{signature}"));
        self.doc(doc.as_deref());
    }

    fn shape<F: Listed>(
        &mut self,
        contract: &Contract,
        shape: &ShapeSource<F>,
    ) -> Result<(), String> {
        self.block(&format!("### {}", code(&shape.name)));
        self.doc(shape.doc.as_deref());
        self.content(contract, shape)
    }

    fn content<F: Listed>(
        &mut self,
        contract: &Contract,
        shape: &ShapeSource<F>,
    ) -> Result<(), String> {
        let name = &shape.name;
        match &shape.content {
            Content::Type(text) => self.typescript(&format!("type {name} = {text};")),
            Content::Values(values) => {
                let words = union(&contract.words(values)?, "  ");
                self.typescript(&format!("type {name} =\n{words};"));
            }
            Content::Fields(fields) => self.fields(fields),
        }
        Ok(())
    }

    /// A table of the fields, then links to the sections of the groups.
    fn fields<F: Listed>(&mut self, listed: &[F]) {
        let mut fields = Vec::new();
        let mut groups = Vec::new();
        for field in listed {
            field.sort(&mut fields, &mut groups);
        }
        if !fields.is_empty() {
            let rows = fields.into_iter().map(|field| {
                vec![
                    code(&field.name),
                    code(&field.r#type),
                    if field.optional { "No" } else { "Yes" }.to_owned(),
                    field.doc.clone().unwrap_or_default(),
                ]
            });
            self.table(&["Name", "Type", "Required", "Description"], rows);
        }
        if !groups.is_empty() {
            let links: Vec<String> = groups.into_iter().map(group_link).collect();
            self.block(&format!("Shared properties: {}", links.join(", ")));
        }
    }
}
