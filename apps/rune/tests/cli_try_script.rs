//! Tests that a script can't end the app that compiles it.

use std::collections::BTreeSet;
use std::path::Path;
use std::time::Duration;

use usine_rune::trial::{self, LONGEST};
use usine_rune_core::plugins::ScriptCode;

/// Too deep for the stack of a trial in every build. In an optimized one, a level of the cheapest
/// form here takes about 80 bytes.
const LEVELS: usize = 50_000;

/// Tries a script that starts with the first of `files`, and returns the paths that it reaches.
fn try_code(files: &[(&str, &str)], longest: Duration) -> Result<BTreeSet<String>, String> {
    let texts = files
        .iter()
        .map(|(p, t)| ((*p).to_owned(), (*t).to_owned()));
    let code = ScriptCode::new(&[files[0].0], texts.collect());
    let code = code.map_err(|refusal| refusal.words("the script"))?;
    let program = Path::new(env!("CARGO_BIN_EXE_usine-rune"));
    trial::try_code(program, &code, longest).map(|reach| reach.paths().clone())
}

/// Catches code that ends the app at every launch. No count of its brackets finds all of these:
/// one hides them behind the quote of a regular expression and one behind a line that ends without
/// a line feed, and two have none.
#[test]
fn code_that_nests_too_deeply_only_ends_its_trial() {
    let nested = format!("{}1{}", "(".repeat(LEVELS), ")".repeat(LEVELS));
    let regex = format!("const p = /[']/; const a = {nested}; const b = 'ok';");
    let carriage_return = format!("// generated\rconst a = {nested};");
    let unary = format!("const a = {}1;", "! ".repeat(LEVELS));
    let tags = format!(
        "const a = {}{};",
        "<a>".repeat(LEVELS),
        "</a>".repeat(LEVELS)
    );
    for (file, code) in [
        ("init.ts", regex),
        ("init.ts", carriage_return),
        ("init.ts", unary),
        ("init.jsx", tags),
    ] {
        let tried = try_code(&[(file, &code)], LONGEST);
        let start: String = code.chars().take(40).collect();
        let refused = Err(format!("{file} nests its code too deeply"));
        assert_eq!(tried, refused, "{start}");
    }
}

/// Catches a trial that refuses code which the app can run or explain, also because of a file that
/// the script doesn't import, and one that blames the wrong file.
#[test]
fn a_trial_refuses_only_an_imported_file_that_nests_too_deeply() {
    let runs = "import { words } from './lib/words.ts';\nexport const a: string = words((((1))));";
    let wrong = "const = 1;";
    let words = "export const words = (count: number) => `${count} runs`;";
    let reaches = |paths: &[&str]| Ok(paths.iter().map(|path| (*path).to_owned()).collect());
    assert_eq!(
        try_code(&[("init.ts", runs), ("lib/words.ts", words)], LONGEST),
        reaches(&["init.ts", "lib/words.ts"])
    );
    assert_eq!(
        try_code(&[("init.ts", wrong)], LONGEST),
        reaches(&["init.ts"])
    );

    let deep = format!("export const a = {};", "[".repeat(LEVELS));
    let with_deep = |words| {
        let files = [
            ("init.ts", runs),
            ("lib/deep.ts", &deep),
            ("lib/words.ts", words),
        ];
        try_code(&files, LONGEST)
    };
    assert_eq!(with_deep(words), reaches(&["init.ts", "lib/words.ts"]));
    let refused = Err("lib/deep.ts nests its code too deeply".to_owned());
    assert_eq!(with_deep(&format!("import './deep.ts';\n{words}")), refused);
}

/// Catches a trial that only looks for imports and doesn't compile, and one that goes on for as long
/// as its code takes, so that the script stays in **Loading**. Each level doubles the work of the
/// compiler: these take it more than a second, and the search for imports less than a millisecond.
#[test]
fn a_trial_ends_when_the_compiler_takes_too_long() {
    let levels = 22;
    let code = format!(
        "{}{}",
        "try {} finally {".repeat(levels),
        "}".repeat(levels)
    );
    let tried = try_code(&[("init.js", &code)], Duration::from_millis(100));
    let refused = Err("init.js takes too long to compile".to_owned());
    assert_eq!(tried, refused);
}
