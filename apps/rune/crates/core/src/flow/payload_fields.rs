//! CEL payload paths and completion for loop editors.

use std::collections::HashSet;

use crate::api::types::StreamEnvironment;

#[derive(Debug, PartialEq, Eq)]
pub struct PayloadGroup {
    pub heading: String,
    pub fields: Vec<String>,
}

/// Keeps declaration order and groups each variable's nested objects under their own headings.
pub fn payload_groups(environment: &StreamEnvironment) -> Vec<PayloadGroup> {
    let mut paths = Vec::new();
    for variable in &environment.variables {
        visit(
            environment,
            variable.name.clone(),
            &variable.type_name,
            &mut Vec::new(),
            &mut paths,
        );
    }

    // Only a path with descendants gets a separate heading. A list and its [0] share one.
    let parents: HashSet<_> = paths
        .iter()
        .filter_map(|path| {
            let (second_dot, _) = path.match_indices('.').nth(1)?;
            Some(path[..second_dot].trim_end_matches("[0]").to_owned())
        })
        .collect();
    let mut groups: Vec<PayloadGroup> = Vec::new();
    for path in paths {
        let root = path.split('.').next().unwrap_or(&path);
        let end = path
            .match_indices('.')
            .nth(1)
            .map_or(path.len(), |(i, _)| i);
        let nested = path[..end].trim_end_matches("[0]");
        let heading = if parents.contains(nested) {
            nested
        } else {
            root
        };
        if let Some(group) = groups.iter_mut().find(|g| g.heading == heading) {
            group.fields.push(path);
        } else {
            groups.push(PayloadGroup {
                heading: heading.to_owned(),
                fields: vec![path],
            });
        }
    }
    groups
}

fn visit<'a>(
    environment: &'a StreamEnvironment,
    path: String,
    type_name: &'a str,
    ancestors: &mut Vec<&'a str>,
    paths: &mut Vec<String>,
) {
    paths.push(path.clone());
    if let Some(element) = type_name
        .strip_prefix("list<")
        .and_then(|s| s.strip_suffix('>'))
    {
        visit(environment, format!("{path}[0]"), element, ancestors, paths);
    } else if !ancestors.contains(&type_name)
        && let Some(object) = environment.types.iter().find(|ty| ty.name == type_name)
    {
        ancestors.push(type_name);
        for field in &object.fields {
            visit(
                environment,
                format!("{path}.{}", field.name),
                &field.type_name,
                ancestors,
                paths,
            );
        }
        ancestors.pop();
    }
}

/// Inserts `field` at byte offset `cursor` in `text`, replacing any trailing `item...`/`repo...`
/// path token and optionally wrapping in `{{ ... }}` for Markdown prompt templates.
pub fn insert_payload_field(
    text: &str,
    cursor: usize,
    field: &str,
    wrap_braces: bool,
) -> (String, usize) {
    let clamped = cursor.min(text.len());
    let mut safe_cursor = clamped;
    while safe_cursor > 0 && !text.is_char_boundary(safe_cursor) {
        safe_cursor -= 1;
    }
    let before = &text[..safe_cursor];
    let token_start = trailing_path_start(before);
    let prefix = &before[token_start..];
    let inside_braces = before[..token_start].trim_end().ends_with("{{");
    let piece = if wrap_braces && prefix.is_empty() && !inside_braces {
        format!("{{{{ {field} }}}}")
    } else {
        field.to_owned()
    };
    let mut result = String::with_capacity(text.len() + piece.len());
    result.push_str(&text[..token_start]);
    result.push_str(&piece);
    result.push_str(&text[safe_cursor..]);
    (result, token_start + piece.len())
}

fn trailing_path_start(before: &str) -> usize {
    let bytes = before.as_bytes();
    let mut idx = bytes.len();
    while idx > 0 {
        let ch = bytes[idx - 1];
        if ch.is_ascii_alphanumeric() || matches!(ch, b'_' | b'.' | b'[' | b']') {
            idx -= 1;
        } else {
            break;
        }
    }
    let token = &before[idx..];
    if token.starts_with("item") || token.starts_with("repo") {
        idx
    } else {
        before.len()
    }
}
