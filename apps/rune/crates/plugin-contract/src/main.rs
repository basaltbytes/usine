//! Writes or checks the files that follow from `contract.json`.

use std::error::Error;
use std::path::Path;
use std::process::ExitCode;

use usine_rune_plugin_contract::generate::{self, Contract};

const USAGE: &str = "Usage: usine-rune-plugin-contract --write | --check";

fn main() -> Result<ExitCode, Box<dyn Error>> {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR"));
    let contract: Contract =
        serde_json::from_str(&std::fs::read_to_string(folder.join("contract.json"))?)?;
    let files = generate::files(&contract)?;
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["--write"] => {
            for (name, text) in files {
                std::fs::write(folder.join(name), text)?;
            }
            Ok(ExitCode::SUCCESS)
        }
        ["--check"] => {
            let mut stale = false;
            for (name, text) in files {
                // Git can check a file out with CRLF on Windows.
                let current = std::fs::read_to_string(folder.join(name)).unwrap_or_default();
                if current.replace("\r\n", "\n") != text {
                    stale = true;
                    eprintln!("{name} doesn't follow contract.json");
                }
            }
            if stale {
                eprintln!("Run cargo run -p usine-rune-plugin-contract -- --write");
                return Ok(ExitCode::FAILURE);
            }
            Ok(ExitCode::SUCCESS)
        }
        _ => {
            eprintln!("{USAGE}");
            Ok(ExitCode::FAILURE)
        }
    }
}
