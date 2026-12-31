//! Which files a script reaches through its imports.
//!
//! Only a path that the code writes out brings in its file. A `require` with a computed path, or
//! under another name, brings in none, but still finds a file that another import brought in.
//!
//! RUNE-PIN: the engine compiles every file that it gets, and can't say which ones a script
//! imports. This module parses with the engine's own parser and looks a module up in the order of
//! the engine's `require`, so check both when you bump the pin. The parser can end its process:
//! see [`trial`](super::trial).

use std::collections::BTreeSet;

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    AccessorPropertyType, Argument, CallExpression, Class, ClassElement, Declaration,
    ExportAllDeclaration, ExportFromDeclaration, ExportSpecifier, Expression, Function,
    IdentifierReference, ImportDeclaration, ImportDeclarationSpecifier, ImportOrExportKind,
    MethodDefinitionType, PropertyDefinitionType, StringLiteral, TSInterfaceDeclaration, TSType,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::{ParseOptions, Parser};
use oxc_semantic::{ScopeFlags, Scoping, SemanticBuilder};
use oxc_span::SourceType;
use serde::{Deserialize, Serialize};
use usine_rune_core::plugins::ScriptCode;

/// Every path that the imports of a script lead to, from its first file on. It also has the paths
/// that no file is at, because the script changes when a file appears there.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Reach(BTreeSet<String>);

impl Reach {
    /// Follows the imports of `code`. Calls `before` with the path and the text of each file of
    /// code that it is about to parse.
    pub(super) fn of(code: &ScriptCode, mut before: impl FnMut(&str, &str)) -> Self {
        let entry = code.entry().to_owned();
        let mut reach = Self([entry.clone()].into());
        let mut waiting = vec![entry];
        while let Some(path) = waiting.pop() {
            let Some(text) = code.files().get(&path).filter(|_| !path.ends_with(".json")) else {
                continue;
            };
            before(&path, text);
            for specifier in specifiers(&path, text) {
                for candidate in candidates(&path, &specifier) {
                    let found = code.files().contains_key(&candidate);
                    let new = reach.0.insert(candidate.clone());
                    if found {
                        waiting.extend(new.then_some(candidate));
                        break;
                    }
                }
            }
        }
        reach
    }

    pub fn paths(&self) -> &BTreeSet<String> {
        &self.0
    }
}

/// How the engine parses a script.
pub(super) fn parse_options() -> ParseOptions {
    ParseOptions {
        allow_return_outside_function: true,
        ..ParseOptions::default()
    }
}

/// The language of the file `path`.
pub(super) fn source_type(path: &str) -> SourceType {
    if path.ends_with(".tsx") {
        SourceType::tsx()
    } else if path.ends_with(".jsx") {
        SourceType::unambiguous().with_jsx(true)
    } else if path.ends_with(".ts") {
        SourceType::ts()
    } else {
        SourceType::unambiguous()
    }
}

/// What the file `path` imports while it runs, as it writes that.
fn specifiers(path: &str, text: &str) -> Vec<String> {
    let allocator = Allocator::default();
    // The compiler names what is wrong with a file.
    let parsed = Parser::new(&allocator, text, source_type(path))
        .with_options(parse_options())
        .parse();
    let program = allocator.alloc(parsed.program);
    let mut imports = Imports {
        scoping: SemanticBuilder::new()
            .build(program)
            .semantic
            .into_scoping(),
        found: Vec::new(),
    };
    imports.visit_program(program);
    imports.found
}

struct Imports {
    scoping: Scoping,
    found: Vec<String>,
}

/// Whether an import or an export is of types only, which the engine erases. `names` says of each
/// name whether it is a type.
fn is_erased(kind: ImportOrExportKind, names: impl Iterator<Item = bool>) -> bool {
    kind == ImportOrExportKind::Type || names.reduce(|a, b| a && b).unwrap_or(false)
}

/// Whether the engine erases `member`, which only declares something for the type checker.
fn is_erased_member(member: &ClassElement) -> bool {
    match member {
        ClassElement::MethodDefinition(method) => {
            method.r#type == MethodDefinitionType::TSAbstractMethodDefinition
                || method.value.body.is_none()
        }
        ClassElement::PropertyDefinition(field) => {
            field.declare || field.r#type == PropertyDefinitionType::TSAbstractPropertyDefinition
        }
        ClassElement::AccessorProperty(field) => {
            field.r#type == AccessorPropertyType::TSAbstractAccessorProperty
        }
        ClassElement::TSIndexSignature(_) => true,
        ClassElement::StaticBlock(_) => false,
    }
}

impl Imports {
    fn add(&mut self, specifier: &StringLiteral) {
        self.found.push(specifier.value.display().to_string());
    }

    /// The path that `call` requires, when the code spells it out.
    fn required(&self, call: &CallExpression) -> Option<String> {
        let callee = call.callee.get_identifier_reference()?;
        if callee.name != "require" || self.is_own(callee) {
            return None;
        }
        let path = call.arguments.first().and_then(Argument::as_expression)?;
        let path = match path.get_inner_expression() {
            Expression::StringLiteral(text) => text.value,
            Expression::TemplateLiteral(text) => text.single_quasi()?,
            _ => return None,
        };
        Some(path.display().to_string())
    }

    /// Whether the file itself defines `name`. The engine erases what the file only declares.
    fn is_own(&self, name: &IdentifierReference) -> bool {
        let reference = name.reference_id.get();
        let symbol = reference.and_then(|id| self.scoping.get_reference(id).symbol_id());
        symbol.is_some_and(|symbol| !self.scoping.symbol_flags(symbol).is_ambient())
    }
}

/// Leaves out what the engine erases: a type, and each declaration without code to run.
impl<'a> Visit<'a> for Imports {
    fn visit_declaration(&mut self, declaration: &Declaration<'a>) {
        let is_erased = match declaration {
            Declaration::VariableDeclaration(variables) => variables.declare,
            Declaration::TSEnumDeclaration(names) => names.declare,
            Declaration::TSNamespaceDeclaration(names) => names.declare,
            Declaration::TSExternalModuleDeclaration(module) => module.declare,
            Declaration::TSGlobalDeclaration(_) => true,
            _ => false,
        };
        if !is_erased {
            walk::walk_declaration(self, declaration);
        }
    }

    fn visit_function(&mut self, function: &Function<'a>, flags: ScopeFlags) {
        if !function.declare && function.body.is_some() {
            walk::walk_function(self, function, flags);
        }
    }

    fn visit_class(&mut self, class: &Class<'a>) {
        if !class.declare {
            walk::walk_class(self, class);
        }
    }

    fn visit_class_element(&mut self, member: &ClassElement<'a>) {
        if !is_erased_member(member) {
            walk::walk_class_element(self, member);
        }
    }

    fn visit_ts_interface_declaration(&mut self, _: &TSInterfaceDeclaration<'a>) {}

    fn visit_ts_type(&mut self, _: &TSType<'a>) {}

    fn visit_import_declaration(&mut self, import: &ImportDeclaration<'a>) {
        let names = import.specifiers.iter().flatten();
        let is_type = |name: &ImportDeclarationSpecifier| {
            matches!(name, ImportDeclarationSpecifier::ImportSpecifier(name)
                if name.import_kind == ImportOrExportKind::Type)
        };
        if !is_erased(import.import_kind, names.map(is_type)) {
            self.add(&import.source);
        }
    }

    fn visit_export_from_declaration(&mut self, export: &ExportFromDeclaration<'a>) {
        let is_type = |name: &ExportSpecifier| name.export_kind == ImportOrExportKind::Type;
        if !is_erased(export.export_kind, export.specifiers.iter().map(is_type)) {
            self.add(&export.source);
        }
    }

    fn visit_export_all_declaration(&mut self, export: &ExportAllDeclaration<'a>) {
        if export.export_kind != ImportOrExportKind::Type {
            self.add(&export.source);
        }
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        self.found.extend(self.required(call));
        walk::walk_call_expression(self, call);
    }
}

/// The paths at which the engine looks for `specifier` when the file `from` imports it, the first
/// one first. A module of the app has none.
fn candidates(from: &str, specifier: &str) -> Vec<String> {
    let base = if let Some(path) = specifier.strip_prefix("@self/") {
        resolve("", path)
    } else if specifier.starts_with("./") || specifier.starts_with("../") {
        resolve(
            from.rsplit_once('/').map_or("", |(folder, _)| folder),
            specifier,
        )
    } else {
        None
    };
    let Some(base) = base else {
        return Vec::new();
    };
    let (stem, endings): (&str, &[&str]) = if let Some(stem) = base.strip_suffix(".js") {
        (stem, &[".ts", ".tsx", ".jsx"])
    } else if let Some(stem) = base.strip_suffix(".jsx") {
        (stem, &[".tsx"])
    } else if [".ts", ".tsx", ".json"]
        .iter()
        .any(|end| base.ends_with(end))
    {
        (&base, &[])
    } else {
        (
            &base,
            &[
                ".js",
                ".ts",
                ".tsx",
                ".jsx",
                "/index.js",
                "/index.ts",
                "/index.tsx",
                "/index.jsx",
                "/init.js",
                "/init.ts",
                "/init.tsx",
                "/init.jsx",
                ".json",
            ],
        )
    };
    let others = endings.iter().map(|ending| format!("{stem}{ending}"));
    std::iter::once(base.clone()).chain(others).collect()
}

/// Returns `None` for a path that leads out of the script's folder.
fn resolve(folder: &str, path: &str) -> Option<String> {
    let mut names: Vec<&str> = folder.split('/').filter(|name| !name.is_empty()).collect();
    for name in path.split('/') {
        match name {
            "" | "." => {}
            ".." => drop(names.pop()?),
            name => names.push(name),
        }
    }
    (!names.is_empty()).then(|| names.join("/"))
}
