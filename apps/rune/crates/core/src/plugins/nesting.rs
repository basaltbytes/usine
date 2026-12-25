//! How deeply the code of a script nests.
//!
//! The engine's parser for TypeScript, JSX, and modules calls itself for each level. It has no
//! limit of its own, and a thread that runs out of stack ends the app.

/// The most levels that the app compiles. The parser needs up to 2.5 KiB of stack for one, and the
/// smallest thread that compiles has 2 MiB.
const MAX_LEVELS: usize = 256;

/// Whether the brackets of `code` nest deeper than the app compiles.
///
/// This doesn't recognize regular expressions and JSX text, so it can take a bracket in one for
/// code. A closing bracket ends every group inside its own, which corrects such a mistake.
pub(super) fn is_too_deep(code: &str) -> bool {
    let mut open: Vec<u8> = Vec::new();
    let mut rest = code.as_bytes();
    while let [first, after @ ..] = rest {
        let in_template = open.last() == Some(&b'`');
        rest = match first {
            b'\\' => after.get(1..).unwrap_or_default(),
            b'`' if in_template => {
                open.pop();
                after
            }
            b'$' if in_template && after.first() == Some(&b'{') => {
                open.push(b'{');
                &after[1..]
            }
            _ if in_template => after,
            b'\'' | b'"' => behind_text(after, *first),
            b'/' if after.first() == Some(&b'/') => behind(after, b"\n"),
            b'/' if after.first() == Some(&b'*') => behind(&after[1..], b"*/"),
            b'(' | b'[' | b'{' | b'`' => {
                open.push(*first);
                after
            }
            b')' | b']' | b'}' => {
                let opener = match first {
                    b')' => b'(',
                    b']' => b'[',
                    _ => b'{',
                };
                if let Some(place) = open.iter().rposition(|bracket| *bracket == opener) {
                    open.truncate(place);
                }
                after
            }
            _ => after,
        };
        if open.len() > MAX_LEVELS {
            return true;
        }
    }
    false
}

/// What follows the text that ends with `quote`. Without one on the same line, the quote before
/// `text` is an apostrophe, and all of `text` follows.
fn behind_text(text: &[u8], quote: u8) -> &[u8] {
    let mut rest = text;
    while let [first, after @ ..] = rest {
        rest = match first {
            b'\\' => after.get(1..).unwrap_or_default(),
            b'\n' => return text,
            _ if *first == quote => return after,
            _ => after,
        };
    }
    text
}

fn behind<'a>(code: &'a [u8], end: &[u8]) -> &'a [u8] {
    let place = code.windows(end.len()).position(|bytes| bytes == end);
    place.map_or(&[], |at| &code[at + end.len()..])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nested(open: &str, close: &str, levels: usize) -> String {
        format!("x = {}1{};", open.repeat(levels), close.repeat(levels))
    }

    /// Catches a generated file that ends the app at every launch.
    #[test]
    fn code_nests_up_to_the_limit() {
        for (open, close) in [
            ("(", ")"),
            ("[", "]"),
            ("{ a: ", "}"),
            ("f('(', ", ")"),
            ("(/* ) */", ")"),
        ] {
            assert!(!is_too_deep(&nested(open, close, MAX_LEVELS)), "{open}");
            assert!(is_too_deep(&nested(open, close, MAX_LEVELS + 1)), "{open}");
        }
        // A substitution in a template is two levels: the template, and the brackets.
        assert!(!is_too_deep(&nested("`${", "}`", MAX_LEVELS / 2)));
        assert!(is_too_deep(&nested("`${", "}`", MAX_LEVELS / 2 + 1)));
    }

    /// Catches a long file that the app refuses because of brackets in its text.
    #[test]
    fn brackets_that_are_not_code_add_no_level() {
        for line in [
            r#"say(":(", 'it\'s (', `(${name} [`);"#,
            "// One (, and an apostrophe that isn't closed",
            "/* [ { ( */",
            r"list.push(text.split(/\(/));",
            "list.push(text.split(/[(]/));",
            "const Text = () => { return <p>Don't (</p>; };",
        ] {
            let code = format!("{line}\n").repeat(MAX_LEVELS * 2);
            assert!(!is_too_deep(&code), "{line}");
        }
    }
}
