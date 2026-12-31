//! Lets a script say where it throws a value that isn't an `Error`.
//!
//! RUNE-PIN: such a value has no stack. The engine knows where it was thrown, but tells nobody. So
//! the app passes each thrown value through a function of the host, which notes the place, and each
//! caught one through another, which forgets it. What the code does and its lines stay the same.

use std::borrow::Cow;
use std::collections::BTreeSet;

use oxc_allocator::Allocator;
use oxc_ast::ast::{BindingIdentifier, CatchClause, Expression, ThrowStatement};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_span::GetSpan;

use super::imports::{parse_options, source_type};

/// The global that notes a value and returns it. `ui.js` has the function.
pub(super) const NOTES_THROWN: &str = "__usineThrown";
/// The global that forgets a value, because the script caught it. `ui.js` has the function.
pub(super) const NOTES_CAUGHT: &str = "__usineCaught";
/// The name of a caught value to which the script gives none.
const UNNAMED: &str = "__usineValue";

/// The errors of the language, which have a stack.
const ERRORS: [&str; 8] = [
    "AggregateError",
    "Error",
    "EvalError",
    "RangeError",
    "ReferenceError",
    "SyntaxError",
    "TypeError",
    "URIError",
];

/// The code of the file `path`, in which each `throw` notes its place. Code that doesn't parse
/// stays as it is, because the compiler names what is wrong with it.
pub(super) fn note_places<'a>(path: &str, text: &'a str) -> Cow<'a, str> {
    if path.ends_with(".json") || !(text.contains("throw") || text.contains("catch")) {
        return text.into();
    }
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, text, source_type(path))
        .with_options(parse_options())
        .parse();
    if !parsed.diagnostics.is_empty() {
        return text.into();
    }
    let mut throws = Throws::default();
    throws.visit_program(&parsed.program);
    let mut edits = throws.edits;
    for (class, [start, end]) in throws.thrown {
        // The place of a new error is in its stack, with the column that the user sees.
        if class.is_some_and(|class| !throws.declared.contains(class)) {
            continue;
        }
        // The space is for `throw"a"`, and the second pair for `throw a, b`.
        edits.push((start, format!(" {NOTES_THROWN}((")));
        edits.push((end, "))".to_owned()));
    }
    if edits.is_empty() {
        return text.into();
    }
    // A `throw` can be inside the value of another one.
    edits.sort_by_key(|(at, _)| *at);
    let mut noted = String::with_capacity(text.len() + edits.len() * 2 * NOTES_THROWN.len());
    let mut done = 0;
    for (at, edit) in edits {
        noted.push_str(&text[done..at]);
        noted.push_str(&edit);
        done = at;
    }
    noted.push_str(&text[done..]);
    noted.into()
}

/// What a file throws and catches.
#[derive(Default)]
struct Throws {
    /// The start and the end of each thrown value, with the name of its class when that is one of
    /// [`ERRORS`].
    thrown: Vec<(Option<&'static str>, [usize; 2])>,
    /// Those of [`ERRORS`] that the file declares itself.
    declared: BTreeSet<&'static str>,
    /// What to insert for the caught values, and where.
    edits: Vec<(usize, String)>,
}

impl<'a> Visit<'a> for Throws {
    fn visit_throw_statement(&mut self, throw: &ThrowStatement<'a>) {
        let span = throw.argument.span();
        let place = [span.start as usize, span.end as usize];
        self.thrown.push((new_error(&throw.argument), place));
        walk::walk_throw_statement(self, throw);
    }

    fn visit_catch_clause(&mut self, catch: &CatchClause<'a>) {
        let body = catch.body.span.start as usize;
        let name = match &catch.param {
            None => {
                self.edits.push((body, format!("({UNNAMED})")));
                Some(UNNAMED)
            }
            // The place of a value that the script takes apart stays until the card is drawn. The
            // error names that place only when an equal value was on its way meanwhile.
            Some(param) => param
                .pattern
                .get_identifier_name()
                .map(|name| name.as_str()),
        };
        if let Some(name) = name {
            self.edits
                .push((body + 1, format!("{NOTES_CAUGHT}({name});")));
        }
        walk::walk_catch_clause(self, catch);
    }

    fn visit_binding_identifier(&mut self, declared: &BindingIdentifier<'a>) {
        self.declared.extend(known_error(declared.name.as_str()));
    }
}

/// The class of `value` when that is `new` with the name of an error of the language.
fn new_error(value: &Expression) -> Option<&'static str> {
    let Expression::NewExpression(new) = value else {
        return None;
    };
    known_error(new.callee.get_identifier_reference()?.name.as_str())
}

fn known_error(name: &str) -> Option<&'static str> {
    ERRORS.into_iter().find(|error| *error == name)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a line that moves, a place that nothing notes, and the column of a new error that
    /// isn't that of the user's file.
    #[test]
    fn a_throw_notes_its_value_on_the_same_line() {
        for (path, code, expected) in [
            (
                "init.js",
                "throw a, b;\nthrow new TypeError('c');",
                "throw  __usineThrown((a, b));\nthrow new TypeError('c');",
            ),
            (
                "init.js",
                "class TypeError {}\nthrow new TypeError('c');",
                "class TypeError {}\nthrow  __usineThrown((new TypeError('c')));",
            ),
            (
                "init.js",
                "throw f(() => {\n  throw 1;\n});",
                "throw  __usineThrown((f(() => {\n  throw  __usineThrown((1));\n})));",
            ),
            (
                "init.ts",
                "throw 'é' as string;",
                "throw  __usineThrown(('é' as string));",
            ),
            (
                "init.js",
                "try {} catch (e) {\n}\ntry {} catch {}",
                "try {} catch (e) {__usineCaught(e);\n}\ntry {} catch (__usineValue){__usineCaught(__usineValue);}",
            ),
            (
                "init.jsx",
                "const a = <b>throw</b>;",
                "const a = <b>throw</b>;",
            ),
            ("init.js", "throw;", "throw;"),
            ("a.json", "\"throw 1\"", "\"throw 1\""),
        ] {
            assert_eq!(note_places(path, code), expected, "{code}");
        }
    }
}
