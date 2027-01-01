//! Turns `contract.json` and `ui.json` into the types for editors, the schema of `plugin.json`, Rust
//! names, and the reference pages of the docs.

mod names;
mod pages;
mod schema;
mod types;

use std::collections::BTreeMap;
use std::error::Error;
use std::path::Path;

use serde::Deserialize;

/// `contract.json`, with the shapes of `ui.json` once [`Contract::read`] has both.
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
#[serde(deny_unknown_fields)]
struct Global {
    /// What follows `declare` in TypeScript, as in `function clearTimeout(id: number): void;`.
    declaration: String,
    doc: Option<String>,
}

impl Global {
    fn name(&self) -> &str {
        let (_, rest) = self.declaration.split_once(' ').unwrap_or_default();
        let end = rest.find(|c: char| !c.is_ascii_alphanumeric());
        &rest[..end.unwrap_or(rest.len())]
    }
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
        contract.shapes.extend(ui.expand()?);
        contract.ui = ui;
        contract.check_docs()?;
        Ok(contract)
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
            check(global.name(), "globals", global.doc.as_deref());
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
        std::fs::write(folder.join(name), text)?;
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
        (pages::MANIFEST, pages::manifest(contract)?),
        (pages::FUNCTIONS, pages::functions(contract)?),
        (pages::UI, pages::ui(contract)?),
    ])
}

/// Whether `name` is a word of the TypeScript in `code`.
fn mentions(code: &str, name: &str) -> bool {
    code.split(|c: char| !c.is_ascii_alphanumeric())
        .any(|word| word == name)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serde_json::{Value, json};

    use super::*;

    const FOLDER: &str = "apps/rune/crates/plugin-contract";

    /// Writes the contract of the app into `root`, with `change` applied to each of its two files, and
    /// returns its folder.
    fn copy(root: &Path, change: impl Fn(&str, &mut Value)) -> PathBuf {
        let own = Path::new(env!("CARGO_MANIFEST_DIR"));
        let folder = root.join(FOLDER);
        std::fs::create_dir_all(folder.join("src")).expect("the crate");
        std::fs::create_dir_all(folder.join(pages::UI).parent().expect("a parent"))
            .expect("the docs");
        for name in ["contract.json", "ui.json"] {
            let text = std::fs::read_to_string(own.join(name)).expect(name);
            let mut value: Value = serde_json::from_str(&text).expect("JSON");
            change(name, &mut value);
            std::fs::write(folder.join(name), value.to_string()).expect(name);
        }
        folder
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
        let page = folder.join(pages::FUNCTIONS);
        let text = std::fs::read_to_string(&page).expect("the page");
        std::fs::write(&page, text.replace('\n', "\r\n")).expect("the page");
        assert_eq!(stale(&folder).expect("the contract"), [""; 0]);

        copy(root.path(), |name, file| {
            if name == "contract.json" {
                file["modules"][0]["functions"][0]["doc"] = json!("Another text.");
            }
        });
        let stale = stale(&folder).expect("the contract");
        assert_eq!(stale, ["usine.d.ts", pages::FUNCTIONS]);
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
                let manifest = file["manifest"].as_array_mut().expect("shapes");
                remove(&mut manifest.last_mut().expect("the manifest")["fields"][0]);
            } else {
                file["groups"]["size"][0]["doc"] = json!(" ");
            }
        });
        let words = "Without a doc: commands.run of @usine/desktop, clearTimeout of globals, \
                     w of the group size, $schema of Manifest";
        let error = write(&folder).expect_err("no doc");
        assert_eq!(error.to_string(), words);
        let error = stale(&folder).expect_err("no doc");
        assert_eq!(error.to_string(), words);
        assert!(!folder.join("usine.d.ts").exists());
    }

    /// Catches a module, a function, a node, or a group that is in the contract and not in the docs.
    #[test]
    fn everything_in_the_contract_has_a_heading() {
        let root = tempfile::tempdir().expect("a folder");
        let folder = copy(root.path(), |name, file| {
            if name == "contract.json" {
                let modules = file["modules"].as_array_mut().expect("modules");
                modules.push(json!({
                    "name": "@usine/desktop/new",
                    "functions": [{ "name": "added", "signature": "(): void", "doc": "Is new." }],
                }));
            } else {
                file["groups"]["added"] = json!([{ "name": "a", "type": "b", "doc": "Is new." }]);
            }
        });
        write(&folder).expect("the files");
        let read = |name: &str| std::fs::read_to_string(folder.join(name)).expect(name);
        let json = |name: &str| serde_json::from_str::<Value>(&read(name)).expect("JSON");
        let functions = read(pages::FUNCTIONS);
        let ui = read(pages::UI);
        let has = |page: &str, heading: &str| {
            assert!(page.contains(&format!("\n{heading}\n")), "{heading}");
        };

        for module in json("contract.json")["modules"]
            .as_array()
            .expect("modules")
        {
            let name = module["name"].as_str().expect("a name");
            has(&functions, &format!("## `{name}`"));
            let (_, section) = functions
                .split_once(&format!("\n## `{name}`\n"))
                .expect(name);
            let section = section.split("\n## ").next().expect("a section");
            for function in module["functions"].as_array().expect("functions") {
                let heading = format!("### `{}`", function["name"].as_str().expect("a name"));
                has(section, &heading);
                if name == "@usine/desktop/ui" {
                    has(&ui, &heading);
                }
            }
        }
        let file = json("ui.json");
        for group in file["groups"].as_object().expect("groups").keys() {
            has(&ui, &format!("### `{group}` properties"));
        }
        for shape in file["shapes"].as_array().expect("shapes") {
            for field in shape["fields"].as_array().into_iter().flatten() {
                let listed = match field["group"].as_str() {
                    Some(group) => format!("[`{group}`](#{group}-properties)"),
                    None => format!("\n| `{}` |", field["name"].as_str().expect("a name")),
                };
                assert!(ui.contains(&listed), "{listed} of {}", shape["name"]);
            }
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
