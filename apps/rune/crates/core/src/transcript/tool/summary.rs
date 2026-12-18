use super::*;

// ---------------------------------------------------------------------------
// Burst summarization helpers
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CommandPurpose {
    Tests,
    Build,
    Command,
}

fn command_purpose(command: Option<&str>) -> CommandPurpose {
    let raw = command.unwrap_or("").trim();
    let normalized: String = raw
        .split([' ', '\t'])
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");

    if let Some(script) = parse_package_manager_script(&normalized) {
        return match script {
            "test" => CommandPurpose::Tests,
            "build" => CommandPurpose::Build,
            _ => CommandPurpose::Command,
        };
    }

    if matches!(
        normalized.as_str(),
        "vitest run"
            | "pytest"
            | "python -m pytest"
            | "python3 -m pytest"
            | "cargo test"
            | "go test"
            | "go test ./..."
            | "node --test"
    ) {
        return CommandPurpose::Tests;
    }

    CommandPurpose::Command
}

fn parse_package_manager_script(invocation: &str) -> Option<&str> {
    let tokens: Vec<&str> = invocation.split(' ').collect();
    let (&first, rest) = tokens.split_first()?;
    let after_pm = match first {
        "npm" | "yarn" | "bun" => rest,
        "pnpm" => {
            if rest.first() == Some(&"--filter") {
                let pkg = *rest.get(1)?;
                if !is_valid_package_filter(pkg) {
                    return None;
                }
                &rest[2..]
            } else {
                rest
            }
        }
        _ => return None,
    };
    let after_run = if after_pm.first() == Some(&"run") {
        &after_pm[1..]
    } else {
        after_pm
    };
    if after_run.len() == 1 && matches!(after_run[0], "test" | "build") {
        Some(after_run[0])
    } else {
        None
    }
}

fn is_valid_package_filter(pkg: &str) -> bool {
    let valid_part = |part: &str| {
        let mut bytes = part.bytes();
        let Some(first) = bytes.next() else {
            return false;
        };
        (first.is_ascii_lowercase() || first.is_ascii_digit())
            && bytes.all(|b| {
                b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
            })
    };
    if let Some(scoped) = pkg.strip_prefix('@') {
        let Some((scope, name)) = scoped.split_once('/') else {
            return false;
        };
        valid_part(scope) && valid_part(name)
    } else {
        valid_part(pkg)
    }
}

pub(super) fn activity_key(activity: &ToolActivity) -> String {
    match activity {
        ToolActivity::Files { operation, .. } => match operation {
            FileOperation::Read => "read".to_owned(),
            FileOperation::Edit => "edit".to_owned(),
            FileOperation::Write => "write".to_owned(),
            FileOperation::Change => "change".to_owned(),
        },
        ToolActivity::Command { command } => match command_purpose(command.as_deref()) {
            CommandPurpose::Tests => "tests".to_owned(),
            CommandPurpose::Build => "build".to_owned(),
            CommandPurpose::Command => "command".to_owned(),
        },
        ToolActivity::Search => "Search".to_owned(),
        ToolActivity::Delegation => "Delegation".to_owned(),
        ToolActivity::Operation { title, subject } => format!("op:{title}:{subject}"),
        ToolActivity::Tool => "Tool".to_owned(),
    }
}

fn compact_path(path: &str, all_paths: &[String]) -> Option<String> {
    let chars: Vec<char> = path.chars().collect();
    let window_start = chars.len().saturating_sub(FILE_SUBJECT_LIMIT + 1);
    let windowed: String = chars[window_start..].iter().collect();
    let parts: Vec<&str> = windowed.split('/').collect();
    for depth in 1..parts.len() {
        let suffix = parts[parts.len() - depth..].join("/");
        let slash_suffix = format!("/{suffix}");
        let unique = all_paths
            .iter()
            .all(|other| other == path || (other != &suffix && !other.ends_with(&slash_suffix)));
        if unique {
            return Some(suffix);
        }
    }
    (chars.len() <= FILE_SUBJECT_LIMIT).then(|| path.to_owned())
}

fn is_safe_display_path(name: &str) -> bool {
    !name.trim().is_empty()
        && name.chars().all(|c| {
            c.is_alphanumeric() || matches!(c, ' ' | '.' | '_' | '@' | '(' | ')' | '+' | '/' | '-')
        })
}

fn file_summary(operation: FileOperation, calls: &[&ToolActivity], all_paths: &[String]) -> String {
    let mut paths: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut has_missing_path = false;
    for call in calls {
        if let ToolActivity::Files { paths: ps, .. } = call {
            if ps.is_empty() || ps.iter().any(|p| p.trim().is_empty()) {
                has_missing_path = true;
            }
            for p in ps {
                if seen.insert(p.clone()) {
                    paths.push(p.clone());
                }
            }
        }
    }

    let (verb, noun) = match operation {
        FileOperation::Read => ("read", "read"),
        FileOperation::Edit => ("edited", "edit"),
        FileOperation::Write => ("wrote", "write"),
        FileOperation::Change => ("changed", "change"),
    };

    if has_missing_path {
        let plural = if calls.len() == 1 { "" } else { "s" };
        return format!("{} file {noun}{plural}", calls.len());
    }

    let counted = format!(
        "{verb} {} {}",
        paths.len(),
        if paths.len() == 1 { "file" } else { "files" }
    );
    if paths.len() > 2 {
        return counted;
    }

    let mut names = Vec::with_capacity(paths.len());
    for p in &paths {
        let Some(compact) = compact_path(p, all_paths) else {
            return counted;
        };
        names.push(compact);
    }

    let subject = names.join(", ");
    let readable = names.iter().all(|name| is_safe_display_path(name));
    if subject.chars().count() <= FILE_SUBJECT_LIMIT && readable {
        format!("{verb} {subject}")
    } else {
        counted
    }
}

pub(super) fn activity_summary(
    first: &ToolActivity,
    calls: &[&ToolActivity],
    all_paths: &[String],
) -> String {
    let count = calls.len();
    let plural = if count == 1 { "" } else { "s" };
    match first {
        ToolActivity::Files { operation, .. } => file_summary(*operation, calls, all_paths),
        ToolActivity::Command { command } => match command_purpose(command.as_deref()) {
            CommandPurpose::Tests => {
                if count == 1 {
                    "ran tests".to_owned()
                } else {
                    format!("ran tests {count} times")
                }
            }
            CommandPurpose::Build => {
                if count == 1 {
                    "ran a build".to_owned()
                } else {
                    format!("ran {count} builds")
                }
            }
            CommandPurpose::Command => format!("ran {count} command{plural}"),
        },
        ToolActivity::Search => {
            if count == 1 {
                "searched".to_owned()
            } else {
                format!("searched {count} times")
            }
        }
        ToolActivity::Delegation => format!("delegated {count} task{plural}"),
        ToolActivity::Operation { title, subject } => {
            let name = field_label(title).to_lowercase();
            let short = if subject.chars().count() > FILE_SUBJECT_LIMIT {
                format!(
                    "{}…",
                    subject
                        .chars()
                        .take(FILE_SUBJECT_LIMIT - 1)
                        .collect::<String>()
                )
            } else {
                subject.clone()
            };
            if count == 1 {
                format!("{name} {short}")
            } else {
                format!("{name} {short} ({count} calls)")
            }
        }
        ToolActivity::Tool => format!("{count} tool call{plural}"),
    }
}

pub(super) fn capitalize_first(text: &str) -> String {
    let mut chars = text.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::with_capacity(text.len());
    for upper in first.to_uppercase() {
        out.push(upper);
    }
    out.push_str(chars.as_str());
    out
}
