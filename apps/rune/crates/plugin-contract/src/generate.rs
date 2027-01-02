//! Turns `contract.json`, `manifest.json`, and `ui.json` into the types for editors, the schema of
//! `plugin.json`, Rust names, and the reference pages of the docs.

mod names;
mod pages;
mod schema;
mod types;

use std::collections::BTreeMap;
use std::error::Error;
use std::path::Path;

use serde::Deserialize;

/// `contract.json`, with what `manifest.json` and `ui.json` hold once [`Contract::read`] has all three.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Contract {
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
    #[serde(skip)]
    manifest: Vec<ShapeSource>,
    #[serde(skip)]
    ui: UiSource,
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
    doc: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(try_from = "GlobalFields")]
struct Global {
    name: String,
    declaration: String,
    doc: Option<String>,
}

/// A global as `contract.json` writes it.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GlobalFields {
    /// What follows `declare` in TypeScript: `function name(…): …;` or `const name: …;`.
    declaration: String,
    doc: Option<String>,
}

impl TryFrom<GlobalFields> for Global {
    type Error = String;

    fn try_from(GlobalFields { declaration, doc }: GlobalFields) -> Result<Self, String> {
        let name = declared_name(&declaration).ok_or_else(|| {
            format!("A global is `function name(…): …;` or `const name: …;`, not `{declaration}`")
        })?;
        Ok(Self {
            name: name.to_owned(),
            declaration,
            doc,
        })
    }
}

fn declared_name(declaration: &str) -> Option<&str> {
    let (keyword, rest) = declaration.split_once(char::is_whitespace)?;
    let end = match keyword {
        "function" => rest.find(['(', '<'])?,
        "const" => rest.find(':')?,
        _ => return None,
    };
    let name = rest[..end].trim();
    is_identifier(name).then_some(name)
}

/// `ui.json`: the shapes that the nodes of `@usine/desktop/ui` take.
#[derive(Debug, Default, Deserialize)]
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

/// The fields that `listed` has itself, and the names of its groups.
fn sorted<F: Listed>(listed: &[F]) -> (Vec<&FieldSource>, Vec<&str>) {
    let (mut fields, mut groups) = (Vec::new(), Vec::new());
    for entry in listed {
        entry.sort(&mut fields, &mut groups);
    }
    (fields, groups)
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

#[derive(Clone, Debug, Deserialize)]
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
    fn expand(&self) -> Result<Vec<ShapeSource>, String> {
        let expand = |shape: &ShapeSource<UiField>| {
            let content = match &shape.content {
                Content::Type(text) => Content::Type(text.clone()),
                Content::Values(values) => Content::Values(values.clone()),
                Content::Fields(fields) => {
                    let mut all = Vec::new();
                    for field in fields {
                        match field {
                            UiField::One(field) => all.push(field.clone()),
                            UiField::Group(GroupSource { group }) => {
                                let fields = self.groups.get(group).ok_or_else(|| {
                                    let name = &shape.name;
                                    format!("{name} uses the group {group}, which isn't there")
                                })?;
                                all.extend(fields.iter().cloned());
                            }
                        }
                    }
                    Content::Fields(all)
                }
            };
            Ok(ShapeSource {
                name: shape.name.clone(),
                doc: shape.doc.clone(),
                content,
            })
        };
        self.shapes.iter().map(expand).collect()
    }
}

impl Contract {
    /// Reads the contract in `folder`.
    fn read(folder: &Path) -> Result<Self, Box<dyn Error>> {
        let text = |name: &str| std::fs::read_to_string(folder.join(name));
        let mut contract: Self = serde_json::from_str(&text("contract.json")?)?;
        let ui: UiSource = serde_json::from_str(&text("ui.json")?)?;
        contract.manifest = serde_json::from_str(&text("manifest.json")?)?;
        contract.shapes.extend(ui.expand()?);
        contract.ui = ui;
        contract.check_names()?;
        contract.check_docs()?;
        Ok(contract)
    }

    /// Refuses a shape or a group whose name TypeScript can't read, or would merge with another one.
    /// A group also needs a name that an ID and a link can hold as it is.
    fn check_names(&self) -> Result<(), String> {
        let mut taken = BTreeMap::new();
        for ShapeSource { name, .. } in &self.shapes {
            if !is_identifier(name) {
                return Err(format!(
                    "The shape {name} needs another name: TypeScript can't read it"
                ));
            }
            if taken.insert(name.clone(), "a shape".to_owned()).is_some() {
                return Err(format!("Two shapes have the name {name}"));
            }
        }
        for group in self.ui.groups.keys() {
            let refuse =
                |reason: &str| Err(format!("The group {group} needs another name: {reason}"));
            if !group.starts_with(|c: char| c.is_ascii_alphabetic())
                || !group.chars().all(|c| c.is_ascii_alphanumeric())
            {
                return refuse(
                    "it can have only the letters A to Z and digits, with a letter first",
                );
            }
            let name = types::group_interface(group);
            let holder = format!("the interface of the group {group}");
            if let Some(other) = taken.insert(name.clone(), holder) {
                return refuse(&format!("{name} is {other}"));
            }
        }
        Ok(())
    }

    /// Names each function and each field without a `doc`.
    fn check_docs(&self) -> Result<(), String> {
        let mut missing = Vec::new();
        let mut check = |name: &str, holder: &str, doc: Option<&str>| {
            if doc.is_none_or(|doc| doc.trim().is_empty()) {
                missing.push(format!("{name} of {holder}"));
            }
        };
        for module in &self.modules {
            for function in &module.functions {
                check(&function.name, &module.name, function.doc.as_deref());
            }
        }
        for global in &self.globals {
            check(&global.name, "globals", global.doc.as_deref());
        }
        for (group, fields) in &self.ui.groups {
            for field in fields {
                check(
                    &field.name,
                    &format!("the group {group}"),
                    field.doc.as_deref(),
                );
            }
        }
        for shape in self.own_shapes().iter().chain(&self.manifest) {
            if let Content::Fields(fields) = &shape.content {
                for field in fields {
                    check(&field.name, &shape.name, field.doc.as_deref());
                }
            }
        }
        for shape in &self.ui.shapes {
            if let Content::Fields(fields) = &shape.content {
                for field in fields {
                    if let UiField::One(field) = field {
                        check(&field.name, &shape.name, field.doc.as_deref());
                    }
                }
            }
        }
        if missing.is_empty() {
            return Ok(());
        }
        Err(format!("Without a doc: {}", missing.join(", ")))
    }

    /// The shapes of `contract.json`, without those of `ui.json`.
    fn own_shapes(&self) -> &[ShapeSource] {
        &self.shapes[..self.shapes.len() - self.ui.shapes.len()]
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

/// Writes the files that follow from the contract in `folder`.
pub fn write(folder: &Path) -> Result<(), Box<dyn Error>> {
    for (name, text) in files(&Contract::read(folder)?)? {
        let file = folder.join(name);
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(file, text)?;
    }
    Ok(())
}

/// The files that don't follow from the contract in `folder`.
pub fn stale(folder: &Path) -> Result<Vec<&'static str>, Box<dyn Error>> {
    let mut files = files(&Contract::read(folder)?)?;
    files.retain(|(name, text)| {
        // Git can check a file out with CRLF on Windows.
        let current = std::fs::read_to_string(folder.join(name)).unwrap_or_default();
        current.replace("\r\n", "\n") != *text
    });
    Ok(files.into_iter().map(|(name, _)| name).collect())
}

/// The path of each generated file from the crate, and what it holds.
fn files(contract: &Contract) -> Result<Vec<(&'static str, String)>, String> {
    Ok(vec![
        ("usine.d.ts", types::write(contract)?),
        ("usine.schema.json", schema::write(contract)?),
        ("src/generated.rs", names::write(contract)?),
        ("src/generated/shapes.rs", names::shapes(contract)),
        (pages::MANIFEST, pages::manifest(contract)?),
        (pages::FUNCTIONS, pages::functions(contract)?),
        (pages::UI, pages::ui(contract)?),
    ])
}

/// The declaration in the type of a list of hosts, as `HostDeclaration` in
/// `(host | HostDeclaration)[]`.
fn host_list(r#type: &str) -> Option<&str> {
    r#type.strip_prefix("(host | ")?.strip_suffix(")[]")
}

/// Whether `name` is a word of the TypeScript in `code`.
fn mentions(code: &str, name: &str) -> bool {
    code.split(|c| !in_identifier(c)).any(|word| word == name)
}

/// Whether `c` can be part of a name in TypeScript. Outside ASCII, only white space can't: an accent
/// can be a character of its own, which isn't alphanumeric.
fn in_identifier(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '$') || !(c.is_ascii() || c.is_whitespace())
}

/// Whether TypeScript can read `name` as the name of a declaration.
fn is_identifier(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && name.chars().all(in_identifier)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serde_json::{Value, json};

    use super::*;

    const FOLDER: &str = "apps/rune/crates/plugin-contract";
    const PAGES: &str = "apps/docs/src/content/docs/reference/desktop-plugins";

    /// Writes the contract of the app into `root`, with `change` applied to each of its files, and
    /// returns its folder.
    fn copy(root: &Path, change: impl Fn(&str, &mut Value)) -> PathBuf {
        let own = Path::new(env!("CARGO_MANIFEST_DIR"));
        let folder = root.join(FOLDER);
        std::fs::create_dir_all(folder.join("src")).expect("the crate");
        for name in ["contract.json", "manifest.json", "ui.json"] {
            let text = std::fs::read_to_string(own.join(name)).expect(name);
            let mut value: Value = serde_json::from_str(&text).expect("JSON");
            change(name, &mut value);
            std::fs::write(folder.join(name), value.to_string()).expect(name);
        }
        folder
    }

    /// Adds `value` to the list `name` of `file`.
    fn add(file: &mut Value, name: &str, value: Value) {
        file[name].as_array_mut().expect(name).push(value);
    }

    /// The entry of the list `list` that has this name.
    fn named<'a>(list: &'a mut Value, name: &str) -> &'a mut Value {
        let mut entries = list.as_array_mut().expect("a list").iter_mut();
        entries.find(|entry| entry["name"] == name).expect(name)
    }

    fn page(root: &Path, name: &str) -> String {
        std::fs::read_to_string(root.join(PAGES).join(name)).expect(name)
    }

    /// What follows `heading` in `text`, up to the next heading of its level or above.
    fn section<'a>(text: &'a str, heading: &str) -> &'a str {
        let (_, rest) = text.split_once(&format!("\n{heading}\n")).expect(heading);
        let rest = rest.split("\n## ").next().unwrap_or(rest);
        match heading.starts_with("### ") {
            true => rest.split("\n### ").next().unwrap_or(rest),
            false => rest,
        }
    }

    /// Catches a node that loses its properties without a word, because `ui.json` names a group that
    /// isn't there.
    #[test]
    fn a_contract_with_a_missing_group_is_not_read() {
        let root = tempfile::tempdir().expect("a folder");
        Contract::read(&copy(root.path(), |_, _| {})).expect("the contract of the app");

        let folder = copy(root.path(), |name, file| {
            if name == "ui.json" {
                let groups = file["groups"].as_object_mut().expect("groups");
                groups.remove("identity").expect("the group");
            }
        });
        let error = Contract::read(&folder).expect_err("a group is missing");
        let words = "uses the group identity, which isn't there";
        assert!(error.to_string().ends_with(words), "{error}");
    }

    /// Catches reference pages that stay as they were after the contract changed.
    #[test]
    fn a_changed_doc_makes_the_pages_stale() {
        let root = tempfile::tempdir().expect("a folder");
        let folder = copy(root.path(), |_, _| {});
        write(&folder).expect("the files");
        assert_eq!(stale(&folder).expect("the contract"), [""; 0]);

        // As Git checks the files out on Windows.
        let text = page(root.path(), "functions.md").replace('\n', "\r\n");
        std::fs::write(root.path().join(PAGES).join("functions.md"), text).expect("the page");
        assert_eq!(stale(&folder).expect("the contract"), [""; 0]);

        copy(root.path(), |name, file| {
            if name == "contract.json" {
                file["modules"][0]["functions"][0]["doc"] = json!("Another text.");
            }
        });
        let stale = stale(&folder).expect("the contract");
        let functions = format!("../../../../{PAGES}/functions.md");
        let same = |name: &str| folder.join(name).canonicalize().expect(name);
        assert_eq!(
            stale.into_iter().map(same).collect::<Vec<_>>(),
            [same("usine.d.ts"), same(&functions)]
        );
    }

    /// Catches an empty section or cell in the docs, for a function or a property that has no text.
    #[test]
    fn what_has_no_doc_is_refused_by_name() {
        let root = tempfile::tempdir().expect("a folder");
        let folder = copy(root.path(), |name, file| {
            let remove = |holder: &mut Value| {
                let holder = holder.as_object_mut().expect("an object");
                holder.remove("doc").expect("a doc");
            };
            if name == "contract.json" {
                remove(&mut file["modules"][0]["functions"][1]);
                remove(&mut file["globals"][1]);
                add(
                    file,
                    "globals",
                    json!({ "declaration": "function  read_$cafe\u{301}(): string;" }),
                );
                remove(named(
                    &mut named(&mut file["shapes"], "Need")["fields"],
                    "id",
                ));
            } else if name == "manifest.json" {
                remove(named(&mut named(file, "Manifest")["fields"], "$schema"));
            } else {
                file["groups"]["size"][0]["doc"] = json!(" ");
                let props = named(&mut file["shapes"], "BoxProps");
                remove(named(&mut props["fields"], "pad"));
            }
        });
        let words = "Without a doc: commands.run of @usine/desktop, clearTimeout of globals, \
                     read_$cafe\u{301} of globals, w of the group size, id of Need, \
                     $schema of Manifest, pad of BoxProps";
        let error = write(&folder).expect_err("no doc");
        assert_eq!(error.to_string(), words);
        let error = stale(&folder).expect_err("no doc");
        assert_eq!(error.to_string(), words);
        assert!(!folder.join("usine.d.ts").exists());
    }

    /// Catches a global with an empty or a cut name in the docs.
    #[test]
    fn a_global_without_a_clear_name_is_refused() {
        for declaration in [
            "function (): void;",
            "function /* old */ read(): void;",
            "const limit = 5;",
            "let limit: number;",
            "limit",
        ] {
            let root = tempfile::tempdir().expect("a folder");
            let folder = copy(root.path(), |name, file| {
                if name == "contract.json" {
                    let global = json!({ "declaration": declaration, "doc": "Is global." });
                    add(file, "globals", global);
                }
            });
            let error = write(&folder).expect_err(declaration).to_string();
            assert!(error.contains(&format!("not `{declaration}`")), "{error}");
        }
    }

    /// Catches a group whose section no link can open, because its name ends the link or the ID, and
    /// one whose interface TypeScript can't read.
    #[test]
    fn a_group_that_a_link_or_an_interface_cannot_name_is_refused() {
        for name in ["probe group", "probe)", "probe\"", "probe.group", "2d"] {
            let root = tempfile::tempdir().expect("a folder");
            let folder = copy(root.path(), |file, value| {
                if file == "ui.json" {
                    value["groups"][name] =
                        json!([{ "name": "own", "type": "string", "doc": "Is its own." }]);
                }
            });
            let words = format!("The group {name} needs another name: ");
            for error in [
                write(&folder).expect_err(name),
                stale(&folder).expect_err(name),
            ] {
                assert!(error.to_string().starts_with(&words), "{error}");
            }
            assert!(!folder.join("usine.d.ts").exists());
        }
    }

    /// Catches two declarations with one name, whose properties TypeScript puts together, and a shape
    /// that it can't read.
    #[test]
    fn a_name_that_typescript_would_merge_or_refuse_is_refused() {
        for (list, name, words) in [
            (
                "groups",
                "box",
                "The group box needs another name: BoxProps is a shape",
            ),
            (
                "groups",
                "Size",
                "The group size needs another name: SizeProps is the interface of the group Size",
            ),
            ("shapes", "BoxProps", "Two shapes have the name BoxProps"),
            // A shape of `contract.json`.
            ("shapes", "Worker", "Two shapes have the name Worker"),
            (
                "shapes",
                "2d",
                "The shape 2d needs another name: TypeScript can't read it",
            ),
        ] {
            let root = tempfile::tempdir().expect("a folder");
            let folder = copy(root.path(), |file, value| {
                if file != "ui.json" {
                    return;
                }
                let own = json!([{ "name": "own", "type": "string", "doc": "Is its own." }]);
                match list {
                    "groups" => value["groups"][name] = own,
                    _ => add(value, "shapes", json!({ "name": name, "fields": own })),
                }
            });
            let error = write(&folder).expect_err(words);
            assert_eq!(error.to_string(), words);
            assert!(!folder.join("usine.d.ts").exists());
        }
    }

    /// Catches a part of the contract that the docs leave out, or that is there only in the section
    /// of something else.
    #[test]
    fn everything_in_the_contract_has_its_place() {
        let root = tempfile::tempdir().expect("a folder");
        let folder = copy(root.path(), |_, _| {});
        write(&folder).expect("the files");
        let json = |name: &str| {
            let text = std::fs::read_to_string(folder.join(name)).expect(name);
            serde_json::from_str::<Value>(&text).expect("JSON")
        };
        let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
        let text = |value: &Value| value.as_str().expect("a text").to_owned();
        let (contract, nodes) = (json("contract.json"), json("ui.json"));
        let manifest = page(root.path(), "manifest.md");
        let functions = page(root.path(), "functions.md");
        let ui = page(root.path(), "ui.md");
        let lists_fields = |section: &str, shape: &Value| {
            for field in list(&shape["fields"]) {
                let listed = match field["group"].as_str() {
                    Some(group) => format!("[`{group}`](#group.{group})"),
                    None => format!("\n| `{}` |", text(&field["name"])),
                };
                assert!(section.contains(&listed), "{listed} of {}", shape["name"]);
            }
        };

        for shape in list(&json("manifest.json")) {
            let heading = format!("### `{}`", text(&shape["name"]));
            lists_fields(section(section(&manifest, "## Fields"), &heading), &shape);
        }
        for (title, name) in [
            ("## Icons", "icons"),
            ("## Tones", "tones"),
            ("## Colors", "colors"),
            ("## Text styles", "textStyles"),
            ("## Roles", "roles"),
            ("## Slots", "slots"),
        ] {
            for entry in list(&contract[name]) {
                let word = entry.as_str().or(entry["name"].as_str()).expect("a name");
                let section = section(&manifest, title);
                assert!(section.contains(&format!("`{word}`")), "{word} of {title}");
            }
        }

        for module in list(&contract["modules"]) {
            let name = text(&module["name"]);
            let part = section(&functions, &format!("## `{name}`"));
            for function in list(&module["functions"]) {
                let heading = format!("### `{}`", text(&function["name"]));
                section(part, &heading);
                if name != "@usine/desktop/ui" {
                    continue;
                }
                let node = section(section(&ui, "## Nodes"), &heading);
                for shape in list(&nodes["shapes"]) {
                    let props = format!(": {}", text(&shape["name"]));
                    if props.ends_with("Props") && text(&function["signature"]).contains(&props) {
                        lists_fields(node, &shape);
                    }
                }
            }
        }
        for (group, fields) in nodes["groups"].as_object().expect("groups") {
            let shared = section(&ui, "## Shared properties");
            let heading = format!("### <a id=\"group.{group}\"></a>`{group}` properties");
            let shared = section(shared, &heading);
            lists_fields(shared, &json!({ "name": group, "fields": fields }));
        }
        for shape in list(&nodes["shapes"]) {
            let name = text(&shape["name"]);
            if !name.ends_with("Props") {
                let types = section(&ui, "## Types");
                lists_fields(section(types, &format!("### `{name}`")), &shape);
            }
        }
    }

    /// Catches a section whose text, types, or links aren't those of the contract, and a cell that
    /// breaks its table.
    #[test]
    fn a_section_shows_what_the_contract_says() {
        let root = tempfile::tempdir().expect("a folder");
        let folder = copy(root.path(), |name, file| {
            if name == "contract.json" {
                add(
                    &mut file["modules"][0],
                    "functions",
                    json!({ "name": "probe", "signature": "(): Outer", "doc": "Is called. Throws a `Failure`, no Report." }),
                );
                add(
                    named(&mut file["modules"], "@usine/desktop/ui"),
                    "functions",
                    json!({ "name": "probe", "signature": "(props: ProbeProps): View", "doc": "Is drawn." }),
                );
                add(
                    file,
                    "modules",
                    json!({ "name": "@usine/desktop/probe", "doc": "Is a module.", "functions": [
                        { "name": "added", "signature": "(): Report_Cafe\u{301}", "doc": "Is added." },
                    ] }),
                );
                for name in ["Report_Cafe\u{301}", "Report", "Failure"] {
                    add(
                        file,
                        "shapes",
                        json!({ "name": name, "type": "string", "doc": "Is a report." }),
                    );
                }
                for declaration in [
                    "function  read_$cafe\u{301}(): string;",
                    "function pick<T>(from: T[]): T;",
                    "const  limit : number;",
                ] {
                    add(
                        file,
                        "globals",
                        json!({ "declaration": declaration, "doc": "Is global." }),
                    );
                }
                add(
                    file,
                    "shapes",
                    json!({ "name": "Outer", "fields": [
                        { "name": "inner", "type": "Inner[]", "doc": "First line.\nSecond line." },
                    ] }),
                );
                add(
                    file,
                    "shapes",
                    json!({ "name": "Inner", "doc": "Is inside.", "fields": [
                        { "name": "choice", "type": "\"a\" | \"b\"", "optional": true, "doc": "One of two." },
                    ] }),
                );
                add(file, "slots", json!({ "name": "open", "shape": "view" }));
                add(
                    file,
                    "slots",
                    json!({ "name": "shut", "closed": "not yet" }),
                );
            } else if name == "ui.json" {
                file["groups"]["probeGroup"] = json!([
                    { "name": "shared", "type": "number", "optional": true, "doc": "Is shared." },
                ]);
                add(
                    file,
                    "shapes",
                    json!({ "name": "ProbeProps", "fields": [
                        { "group": "probeGroup" },
                        { "name": "own", "type": "string", "doc": "Is its own." },
                    ] }),
                );
            }
        });
        write(&folder).expect("the files");
        let manifest = page(root.path(), "manifest.md");
        let functions = page(root.path(), "functions.md");
        let ui = page(root.path(), "ui.md");
        let table = "| Name | Type | Required | Description |\n| --- | --- | --- | --- |";

        let slots = section(&manifest, "## Slots");
        assert!(slots.contains("\n| `open` | `view` |\n"), "{slots}");
        assert!(
            slots.contains("\n| `shut` | Not available yet |\n"),
            "{slots}"
        );

        assert_eq!(
            section(section(&functions, "## `@usine/desktop`"), "### `probe`"),
            "\n```ts wrap\nprobe(): Outer\n```\n\nIs called. Throws a `Failure`, no Report.\n"
        );
        assert_eq!(
            section(&functions, "## `@usine/desktop/probe`"),
            "\nIs a module.\n\n### `added`\n\n\
             ```ts wrap\nadded(): Report_Cafe\u{301}\n```\n\nIs added.\n"
        );
        for (name, declaration) in [
            (
                "read_$cafe\u{301}",
                "function  read_$cafe\u{301}(): string;",
            ),
            ("pick", "function pick<T>(from: T[]): T;"),
            ("limit", "const  limit : number;"),
        ] {
            assert_eq!(
                section(section(&functions, "## Globals"), &format!("### `{name}`")),
                format!("\n```ts wrap\n{declaration}\n```\n\nIs global.\n")
            );
        }
        let types = section(&functions, "## Types");
        assert_eq!(
            section(types, "### `Report_Cafe\u{301}`"),
            "\nIs a report.\n\n```ts wrap\ntype Report_Cafe\u{301} = string;\n```\n"
        );
        assert_eq!(
            section(types, "### `Failure`"),
            "\nIs a report.\n\n```ts wrap\ntype Failure = string;\n```\n"
        );
        assert!(!types.contains("### `Report`\n"), "no code names Report");
        let editor = std::fs::read_to_string(folder.join("usine.d.ts")).expect("the types");
        let (_, module) = editor
            .split_once("declare module \"@usine/desktop/probe\" {\n")
            .expect("the module");
        let shared = "  export interface ProbeGroupProps {\n    \
                      /** Is shared. */\n    shared?: number;\n  }\n";
        assert!(editor.contains(shared), "{editor}");
        let own = "  export interface ProbeProps extends ProbeGroupProps {\n    \
                   /** Is its own. */\n    own: string;\n  }\n";
        assert!(editor.contains(own), "{editor}");
        let import = "  import type { Report_Cafe\u{301} } from \"@usine/desktop\";\n";
        assert!(module.starts_with(import), "{module}");
        assert_eq!(
            section(types, "### `Outer`"),
            format!("\n{table}\n| `inner` | `Inner[]` | Yes | First line. Second line. |\n")
        );
        assert_eq!(
            section(types, "### `Inner`"),
            format!(
                "\nIs inside.\n\n{table}\n| `choice` | `\"a\" \\| \"b\"` | No | One of two. |\n"
            )
        );

        assert_eq!(
            section(section(&ui, "## Nodes"), "### `probe`"),
            format!(
                "\n```ts wrap\nprobe(props: ProbeProps): View\n```\n\nIs drawn.\n\n{table}\n\
                 | `own` | `string` | Yes | Is its own. |\n\n\
                 Shared properties: [`probeGroup`](#group.probeGroup)\n"
            )
        );
        assert_eq!(
            section(
                section(&ui, "## Shared properties"),
                "### <a id=\"group.probeGroup\"></a>`probeGroup` properties"
            ),
            format!("\n{table}\n| `shared` | `number` | No | Is shared. |\n")
        );
    }

    /// Catches an editor that marks a correct `egress` as wrong, or accepts what the app refuses.
    #[test]
    fn the_schema_accepts_the_egress_that_the_app_accepts() {
        let root = tempfile::tempdir().expect("a folder");
        let folder = copy(root.path(), |_, _| {});
        write(&folder).expect("the files");
        let text = std::fs::read_to_string(folder.join("usine.schema.json")).expect("the schema");
        let schema = serde_json::from_str(&text).expect("JSON");
        let (mut schemas, mut compiler) = (boon::Schemas::new(), boon::Compiler::new());
        let name = "https://usine.invalid/usine.schema.json";
        compiler.add_resource(name, schema).expect("a resource");
        let schema = compiler.compile(name, &mut schemas).expect("a schema");
        let accepts = |egress: &Value| {
            let manifest = json!({
                "id": "builds",
                "name": "Builds",
                "version": "0.1.0",
                "contract": "0.1",
                "egress": egress,
            });
            schemas.validate(&manifest, schema).is_ok()
        };

        let longest = format!("*.{}example", "a.".repeat(122));
        assert_eq!(longest.len(), 253);
        for host in ["ci.example.com", "*.example.com", "127.0.0.1", &longest] {
            for item in [json!(host), json!({ "host": host })] {
                assert!(accepts(&json!([item])), "{item}");
            }
        }
        let too_long = format!("{longest}e");
        for host in [
            "",
            "CI.example.com",
            "a..b",
            "ci.example.com:8443",
            &too_long,
        ] {
            for item in [json!(host), json!({ "host": host })] {
                assert!(!accepts(&json!([item])), "{item}");
            }
        }

        let all = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
        for (methods, accepted) in [
            (json!(all), true),
            (json!(vec!["GET"; 100]), true),
            (json!(vec!["GET"; 101]), false),
            (json!([]), false),
            (json!(["GET", "get"]), false),
            (json!("GET"), false),
        ] {
            let egress = json!([{ "host": "ci.example.com", "methods": methods }]);
            assert_eq!(accepts(&egress), accepted, "{methods}");
        }
        for (egress, accepted) in [
            (json!([]), true),
            (json!(vec!["a.example"; 32]), true),
            (json!(vec!["a.example"; 33]), false),
            (json!("ci.example.com"), false),
            (json!([1]), false),
            (json!([{ "methods": ["GET"] }]), false),
        ] {
            assert_eq!(accepts(&egress), accepted, "{egress}");
        }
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
