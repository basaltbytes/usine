//! Lets a script say where it throws a value that isn't an `Error`.
//!
//! RUNE-PIN: such a value has no stack. The engine knows where it was thrown, but tells nobody. So
//! the app passes each thrown value through a function of the host, which notes the place, and each
//! caught one through another, which forgets it. What the code does and its lines stay the same.

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::hash::{DefaultHasher, Hash, Hasher};

use oxc_allocator::Allocator;
use oxc_ast::ast::{BindingIdentifier, CatchClause, Expression, ThrowStatement};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_span::GetSpan;

use super::imports::{parse_options, source_type};

/// The names that the app adds to the code of a script.
pub(super) struct Names {
    /// The global that notes a value and returns it. `ui.js` has the function.
    pub thrown: String,
    /// The global that forgets a value, because the script caught it. `ui.js` has the function.
    pub caught: String,
    /// A caught value to which the script gives no name.
    pub value: String,
}

impl Names {
    /// Names that the script with the files `texts` doesn't use, in whatever way it writes its own:
    /// they contain a hash of its code.
    pub fn new<'a>(texts: impl Iterator<Item = &'a str>) -> Self {
        let mut hasher = DefaultHasher::new();
        texts.for_each(|text| text.hash(&mut hasher));
        let hash = hasher.finish();
        Self {
            thrown: format!("__usineThrown{hash:016x}"),
            caught: format!("__usineCaught{hash:016x}"),
            value: format!("__usineValue{hash:016x}"),
        }
    }
}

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
pub(super) fn note_places<'a>(path: &str, text: &'a str, names: &Names) -> Cow<'a, str> {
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
    let mut throws = Throws {
        names,
        thrown: Vec::new(),
        declared: BTreeSet::new(),
        edits: Vec::new(),
    };
    throws.visit_program(&parsed.program);
    let mut edits = throws.edits;
    for (class, [start, end]) in throws.thrown {
        // The place of a new error is in its stack, with the column that the user sees.
        if class.is_some_and(|class| !throws.declared.contains(class)) {
            continue;
        }
        // The space is for `throw"a"`, and the second pair for `throw a, b`.
        edits.push((start, format!(" {}((", names.thrown)));
        edits.push((end, "))".to_owned()));
    }
    if edits.is_empty() {
        return text.into();
    }
    // A `throw` can be inside the value of another one.
    edits.sort_by_key(|(at, _)| *at);
    let mut noted = String::with_capacity(text.len() + edits.len() * 2 * names.thrown.len());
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
struct Throws<'n> {
    names: &'n Names,
    /// The start and the end of each thrown value, with the name of its class when that is one of
    /// [`ERRORS`].
    thrown: Vec<(Option<&'static str>, [usize; 2])>,
    /// Those of [`ERRORS`] that the file declares itself.
    declared: BTreeSet<&'static str>,
    /// What to insert for the caught values, and where.
    edits: Vec<(usize, String)>,
}

impl<'a> Visit<'a> for Throws<'_> {
    fn visit_throw_statement(&mut self, throw: &ThrowStatement<'a>) {
        let span = throw.argument.span();
        let place = [span.start as usize, span.end as usize];
        self.thrown.push((new_error(&throw.argument), place));
        walk::walk_throw_statement(self, throw);
    }

    fn visit_catch_clause(&mut self, catch: &CatchClause<'a>) {
        let body = catch.body.span;
        let [start, end] = [body.start as usize, body.end as usize];
        let Names { caught, value, .. } = self.names;
        let Some(param) = &catch.param else {
            self.edits.push((start, format!("({value})")));
            self.edits.push((start + 1, format!("{caught}({value});")));
            return walk::walk_catch_clause(self, catch);
        };
        if let Some(name) = param.pattern.get_identifier_name() {
            self.edits.push((start + 1, format!("{caught}({name});")));
        } else {
            // `catch ({ a }) {}` becomes `catch (value){caught(value);let { a }=(value);{}}`. The
            // block of the script stays one of its own, because it can declare a name that the
            // pattern reads from outside.
            let pattern = param.pattern.span();
            let written = param.type_annotation.as_ref().map(|written| written.span);
            let before = format!("{value}){{{caught}({value});let ");
            self.edits.push((pattern.start as usize, before));
            let after = written.unwrap_or(pattern).end as usize;
            self.edits.push((after, format!("=({value}")));
            self.edits.push((start, ";".to_owned()));
            self.edits.push((end, "}".to_owned()));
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
        let names = Names {
            thrown: "THROWN".to_owned(),
            caught: "CAUGHT".to_owned(),
            value: "VALUE".to_owned(),
        };
        for (path, code, expected) in [
            (
                "init.js",
                "throw a, b;\nthrow new TypeError('c');",
                "throw  THROWN((a, b));\nthrow new TypeError('c');",
            ),
            (
                "init.js",
                "class TypeError {}\nthrow new TypeError('c');",
                "class TypeError {}\nthrow  THROWN((new TypeError('c')));",
            ),
            (
                "init.js",
                "throw f(() => {\n  throw 1;\n});",
                "throw  THROWN((f(() => {\n  throw  THROWN((1));\n})));",
            ),
            (
                "init.ts",
                "throw 'é' as string;",
                "throw  THROWN(('é' as string));",
            ),
            (
                "init.js",
                "try {} catch (e) {\n}\ntry {} catch {}",
                "try {} catch (e) {CAUGHT(e);\n}\ntry {} catch (VALUE){CAUGHT(VALUE);}",
            ),
            (
                "init.jsx",
                "const a = <b>throw</b>;",
                "const a = <b>throw</b>;",
            ),
            ("init.js", "throw;", "throw;"),
            ("a.json", "\"throw 1\"", "\"throw 1\""),
        ] {
            assert_eq!(note_places(path, code, &names), expected, "{code}");
        }
    }
}
