//! Tests that a script can't end the app that compiles it.

use std::path::Path;

use usine_rune::trial;
use usine_rune_core::plugins::ScriptCode;

/// Too deep for the stack of a trial in every build. In an optimized one, a level of the cheapest
/// form here takes about 80 bytes.
const LEVELS: usize = 50_000;

/// Tries a script that starts with the first of `files`.
fn try_code(files: &[(&str, &str)]) -> Result<(), String> {
    let texts = files
        .iter()
        .map(|(p, t)| ((*p).to_owned(), (*t).to_owned()));
    let code = ScriptCode::new(&[files[0].0], texts.collect());
    let code = code.map_err(|refusal| refusal.words("the script"))?;
    trial::try_code(Path::new(env!("CARGO_BIN_EXE_usine-rune")), &code).map(drop)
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

/// Catches a trial that refuses code which the app can run or explain, also because of a file that
/// the script doesn't import, and one that blames the wrong file.
#[test]
fn a_trial_refuses_only_an_imported_file_that_nests_too_deeply() {
    let runs = "import { words } from './lib/words';\nexport const a: string = words((((1))));";
    let wrong = "const = 1;";
    let words = "export const words = (count: number) => `${count} runs`;";
    assert_eq!(
        try_code(&[("init.ts", runs), ("lib/words.ts", words)]),
        Ok(())
    );
    assert_eq!(try_code(&[("init.ts", wrong)]), Ok(()));

    let deep = format!("export const a = {};", "[".repeat(LEVELS));
    let with_deep = |words| {
        try_code(&[
            ("init.ts", runs),
            ("lib/deep.ts", &deep),
            ("lib/words.ts", words),
        ])
    };
    assert_eq!(with_deep(words), Ok(()));
    let refused = Err("lib/deep.ts nests its code too deeply".to_owned());
    assert_eq!(with_deep(&format!("import './deep';\n{words}")), refused);
}
