//! Lets a script say where it throws a value that isn't an `Error`.
//!
//! RUNE-PIN: such a value has no stack. The engine knows where it was thrown, but tells nobody. So
//! the app passes each thrown value through a function of the host, which notes the place. The
//! lines of the code stay the same.

use std::borrow::Cow;

use oxc_allocator::Allocator;
use oxc_ast::ast::{Expression, ThrowStatement};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_span::GetSpan;

use super::imports::{parse_options, source_type};

/// The global that notes a value and returns it. `ui.js` has the function.
pub(super) const NOTES_THROWN: &str = "__usineThrown";

/// The code of the file `path`, in which each `throw` notes its place. Code that doesn't parse
/// stays as it is, because the compiler names what is wrong with it.
pub(super) fn note_places<'a>(path: &str, text: &'a str) -> Cow<'a, str> {
    if path.ends_with(".json") || !text.contains("throw") {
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
    if throws.edits.is_empty() {
        return text.into();
    }
    // A `throw` can be inside the value of another one.
    throws.edits.sort_by_key(|(at, _)| *at);
    let mut noted = String::with_capacity(text.len() + throws.edits.len() * NOTES_THROWN.len());
    let mut done = 0;
    for (at, edit) in throws.edits {
        noted.push_str(&text[done..at]);
        noted.push_str(&edit);
        done = at;
    }
    noted.push_str(&text[done..]);
    noted.into()
}

/// What to insert, and where.
#[derive(Default)]
struct Throws {
    edits: Vec<(usize, String)>,
}

impl<'a> Visit<'a> for Throws {
    fn visit_throw_statement(&mut self, throw: &ThrowStatement<'a>) {
        if !is_error(&throw.argument) {
            let span = throw.argument.span();
            // The second pair is for `throw a, b`.
            let before = format!("{NOTES_THROWN}((");
            self.edits.push((span.start as usize, before));
            self.edits.push((span.end as usize, "))".to_owned()));
        }
        walk::walk_throw_statement(self, throw);
    }
}

/// Whether `value` is an error of the language, which has a stack.
fn is_error(value: &Expression) -> bool {
    let Expression::NewExpression(new) = value else {
        return false;
    };
    let class = new.callee.get_identifier_reference();
    class.is_some_and(|class| class.name.ends_with("Error"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a changed value, a line that moves, and code that no longer parses.
    #[test]
    fn a_throw_notes_its_value_on_the_same_line() {
        for (path, code, expected) in [
            (
                "init.js",
                "throw 'a' // why\n",
                "throw __usineThrown(('a')) // why\n",
            ),
            (
                "init.js",
                "throw a, b;\nthrow new TypeError('c');",
                "throw __usineThrown((a, b));\nthrow new TypeError('c');",
            ),
            (
                "init.js",
                "throw f(() => {\n  throw 1;\n});",
                "throw __usineThrown((f(() => {\n  throw __usineThrown((1));\n})));",
            ),
            (
                "init.ts",
                "throw 'é' as string;",
                "throw __usineThrown(('é' as string));",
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
