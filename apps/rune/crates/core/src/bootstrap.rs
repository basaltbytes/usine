//! Idempotent bootstrap of a local usine instance directory.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use thiserror::Error;
use tracing::{debug, info};

/// Minimal provider-free starter `usine.yaml` for a new local instance.
///
/// Omits `settings.web_pages` so `@usine/server` applies its own default.
pub const STARTER_YAML: &str = "\
version: 2
repos: []
";

/// Backward-compatible alias for [`STARTER_YAML`].
pub const ESSENTIAL_STARTER_YAML: &str = STARTER_YAML;

const DEFAULT_GITIGNORE: &str = ".usine/\n.env\n";

#[derive(Debug, Error)]
pub enum BootstrapError {
    #[error("failed to prepare instance directory at {}: {source}", path.display())]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
}

/// Summary of files and folders created while preparing an instance directory.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BootstrapResult {
    pub instance_dir: PathBuf,
    pub created_config: bool,
    pub created_agents_dir: bool,
    pub created_gitignore: bool,
}

/// Ensures `dir` is ready to run `@usine/server` without overwriting existing configuration.
///
/// When `usine.yaml` is absent, creates the directory, writes the minimal essential-mode
/// `usine.yaml`, ensures `agents/` exists, and creates `.gitignore` if absent. When `usine.yaml`
/// already exists, leaves it untouched and only ensures `agents/` exists.
pub fn ensure_essential_instance(dir: &Path) -> Result<BootstrapResult, BootstrapError> {
    fs::create_dir_all(dir).map_err(|source| BootstrapError::Io {
        path: dir.to_path_buf(),
        source,
    })?;

    let config_path = dir.join("usine.yaml");
    let created_config = create_file_if_missing(&config_path, STARTER_YAML.as_bytes())?;

    let agents_dir = dir.join("agents");
    let agents_existed = agents_dir.is_dir();
    fs::create_dir_all(&agents_dir).map_err(|source| BootstrapError::Io {
        path: agents_dir.clone(),
        source,
    })?;
    let created_agents_dir = !agents_existed;

    let created_gitignore = if created_config {
        let gitignore_path = dir.join(".gitignore");
        create_file_if_missing(&gitignore_path, DEFAULT_GITIGNORE.as_bytes())?
    } else {
        false
    };

    if created_config || created_agents_dir || created_gitignore {
        info!(
            instance_dir = %dir.display(),
            created_config,
            created_agents_dir,
            created_gitignore,
            "Prepared essential-mode instance directory"
        );
    } else {
        debug!(
            instance_dir = %dir.display(),
            "Existing instance directory already ready"
        );
    }

    Ok(BootstrapResult {
        instance_dir: dir.to_path_buf(),
        created_config,
        created_agents_dir,
        created_gitignore,
    })
}

fn create_file_if_missing(path: &Path, content: &[u8]) -> Result<bool, BootstrapError> {
    match OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(mut file) => {
            file.write_all(content)
                .and_then(|()| file.sync_all())
                .map_err(|source| BootstrapError::Io {
                    path: path.to_path_buf(),
                    source,
                })?;
            Ok(true)
        }
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        Err(source) => Err(BootstrapError::Io {
            path: path.to_path_buf(),
            source,
        }),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn bootstraps_empty_directory_with_essential_starter_config() {
        let tmp = TempDir::new().expect("temp dir");
        let dir = tmp.path().join("fresh-instance");

        let first = ensure_essential_instance(&dir).expect("first bootstrap");
        assert!(first.created_config);
        assert!(first.created_agents_dir);
        assert!(first.created_gitignore);

        let written_yaml = fs::read_to_string(dir.join("usine.yaml")).expect("read yaml");
        assert_eq!(written_yaml, STARTER_YAML);
        assert_eq!(written_yaml, "version: 2\nrepos: []\n");
        assert!(!written_yaml.contains("web_pages"));
        assert!(dir.join("agents").is_dir());
        assert_eq!(
            fs::read_to_string(dir.join(".gitignore")).expect("read gitignore"),
            ".usine/\n.env\n"
        );

        // Second run is a clean no-op.
        let second = ensure_essential_instance(&dir).expect("second bootstrap");
        assert!(!second.created_config);
        assert!(!second.created_agents_dir);
        assert!(!second.created_gitignore);
    }

    #[test]
    fn preserves_existing_usine_yaml_untouched_and_ensures_agents_dir() {
        let tmp = TempDir::new().expect("temp dir");
        let existing_yaml = "version: 2\nsettings:\n  web_pages: essential\nrepos: []\n";
        fs::write(tmp.path().join("usine.yaml"), existing_yaml).expect("write existing");

        let result = ensure_essential_instance(tmp.path()).expect("bootstrap existing");
        assert!(!result.created_config);
        assert!(result.created_agents_dir);
        assert!(!result.created_gitignore);
        assert!(tmp.path().join("agents").is_dir());
        assert!(!tmp.path().join(".gitignore").exists());
        assert_eq!(
            fs::read_to_string(tmp.path().join("usine.yaml")).expect("read yaml"),
            existing_yaml
        );
    }
}
