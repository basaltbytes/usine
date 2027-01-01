//! Writes or checks the files that follow from `contract.json`, `manifest.json`, and `ui.json`.

use std::error::Error;
use std::path::Path;
use std::process::ExitCode;

use usine_rune_plugin_contract::generate;

const USAGE: &str = "Usage: usine-rune-plugin-contract --write | --check";

fn main() -> Result<ExitCode, Box<dyn Error>> {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR"));
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["--write"] => {
            generate::write(folder)?;
            Ok(ExitCode::SUCCESS)
        }
        ["--check"] => {
            let stale = generate::stale(folder)?;
            if stale.is_empty() {
                return Ok(ExitCode::SUCCESS);
            }
            for name in stale {
                eprintln!("{name} doesn't follow contract.json, manifest.json, and ui.json");
            }
            eprintln!("Run cargo run -p usine-rune-plugin-contract -- --write");
            Ok(ExitCode::FAILURE)
        }
        _ => {
            eprintln!("{USAGE}");
            Ok(ExitCode::FAILURE)
        }
    }
}
