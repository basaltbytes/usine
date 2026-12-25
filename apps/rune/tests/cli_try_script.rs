//! Tests that a script can't end the app that compiles it.

use std::collections::BTreeMap;
use std::path::Path;

use usine_rune::trial::try_files;

/// Too deep for the stack of a trial in every build. In an optimized one, a level of the cheapest
/// form here takes about 80 bytes.
const LEVELS: usize = 50_000;

fn try_code(files: &[(&str, &str)]) -> Result<(), String> {
    let files = files.iter().map(|(path, text)| (*path, *text));
    let files: BTreeMap<String, String> =
        files.map(|(p, t)| (p.to_owned(), t.to_owned())).collect();
    try_files(Path::new(env!("CARGO_BIN_EXE_usine-rune")), &files)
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
        let tried = try_code(&[(file, &code)]);
        let start: String = code.chars().take(40).collect();
        let refused = Err(format!("{file} nests its code too deeply"));
        assert_eq!(tried, refused, "{start}");
    }
}

/// Catches a trial that refuses code which the app can run or explain, and one that blames the
/// wrong file.
#[test]
fn a_trial_refuses_only_the_file_that_nests_too_deeply() {
    let runs = "import { words } from './lib/words';\nexport const a: string = words((((1))));";
    let wrong = "const = 1;";
    let words = "export const words = (count: number) => `${count} runs`;";
    assert_eq!(
        try_code(&[("init.ts", runs), ("lib/words.ts", words)]),
        Ok(())
    );
    assert_eq!(try_code(&[("init.ts", wrong)]), Ok(()));

    let deep = format!("export const a = {};", "[".repeat(LEVELS));
    let files = [
        ("init.ts", runs),
        ("lib/deep.ts", &deep),
        ("lib/words.ts", words),
    ];
    let refused = Err("lib/deep.ts nests its code too deeply".to_owned());
    assert_eq!(try_code(&files), refused);
}
