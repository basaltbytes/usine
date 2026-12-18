use super::blocks::{decode_block, decode_inline};
use super::{
    BadgeTone, ContentOmission, MAX_RECURSION_DEPTH, NavNode, SectionBadge, WalkthroughDecodeError,
    WalkthroughErrorCard, WalkthroughFile, WalkthroughFileDiff, WalkthroughLang,
    WalkthroughPayload, WalkthroughPr, WalkthroughSection, WalkthroughStats, decode_file_status,
    invalid, is_valid_git_sha, optional_str, optional_string_vec, optional_u64, require_array,
    require_i64, require_object, require_str, require_u64,
};
use serde_json::Value;

/// Unwraps `{ "payload": ..., "source": ... }` step output envelopes into their inner payload,
/// returning bare payloads unchanged.
pub fn unwrap_walkthrough_payload(raw: &Value) -> &Value {
    match raw.as_object().and_then(|obj| obj.get("payload")) {
        Some(inner) => inner,
        None => raw,
    }
}

/// Decodes a raw JSON step output (either `{ payload, source }` or bare payload) into a typed
/// [`WalkthroughPayload`].
pub fn decode_walkthrough(raw: &Value) -> Result<WalkthroughPayload, WalkthroughDecodeError> {
    let value = unwrap_walkthrough_payload(raw);
    let lang = detect_lang(value);

    let Some(obj) = value.as_object() else {
        return Err(WalkthroughDecodeError::Invalid {
            message: "expected walkthrough payload JSON object".to_owned(),
            lang,
        });
    };

    let format_raw = require_i64(obj, "format").map_err(|msg| invalid(msg, lang))?;
    let format = match format_raw {
        1 => 1u8,
        2 => 2u8,
        other => {
            return Err(WalkthroughDecodeError::UnsupportedFormat {
                format: other,
                lang,
            });
        }
    };

    let walkthrough_raw = require_u64(obj, "walkthrough").map_err(|msg| invalid(msg, lang))?;
    if walkthrough_raw != 1 {
        return Err(invalid(
            format!("unsupported walkthrough schema version {walkthrough_raw}; expected 1"),
            lang,
        ));
    }
    let walkthrough = 1u8;

    let title = require_str(obj, "title")
        .map_err(|msg| invalid(msg, lang))?
        .to_owned();
    let commit = require_str(obj, "commit")
        .map_err(|msg| invalid(msg, lang))?
        .to_owned();
    let head_distance = require_i64(obj, "headDistance").map_err(|msg| invalid(msg, lang))?;

    let decoded_lang = match require_str(obj, "lang").map_err(|msg| invalid(msg, lang))? {
        "en" => WalkthroughLang::En,
        "fr" => WalkthroughLang::Fr,
        other => {
            return Err(invalid(
                format!("unsupported lang `{other}`; expected `en` or `fr`"),
                lang,
            ));
        }
    };

    let meta_obj = require_object(obj, "meta").map_err(|msg| invalid(msg, lang))?;
    let mut meta = Vec::with_capacity(meta_obj.len());
    for (k, v) in meta_obj {
        let Some(s) = v.as_str() else {
            return Err(invalid(format!("meta.{k} must be a string"), lang));
        };
        meta.push((k.clone(), s.to_owned()));
    }

    let preset = optional_str(obj, "preset")
        .map_err(|msg| invalid(msg, lang))?
        .map(ToOwned::to_owned);

    let pr = match obj.get("pr") {
        None | Some(Value::Null) => None,
        Some(v) => Some(decode_pr(v).map_err(|msg| invalid(msg, lang))?),
    };

    let files_arr = require_array(obj, "files").map_err(|msg| invalid(msg, lang))?;
    let mut files = Vec::with_capacity(files_arr.len());
    for (idx, item) in files_arr.iter().enumerate() {
        files.push(
            decode_file(item).map_err(|msg| invalid(format!("files[{idx}]: {msg}"), lang))?,
        );
    }

    let nav_arr = require_array(obj, "nav").map_err(|msg| invalid(msg, lang))?;
    let mut nav = Vec::with_capacity(nav_arr.len());
    for (idx, item) in nav_arr.iter().enumerate() {
        nav.push(
            decode_nav_node(item, 0).map_err(|msg| invalid(format!("nav[{idx}]: {msg}"), lang))?,
        );
    }

    let sections_arr = require_array(obj, "sections").map_err(|msg| invalid(msg, lang))?;
    let mut sections = Vec::with_capacity(sections_arr.len());
    for (idx, item) in sections_arr.iter().enumerate() {
        sections.push(
            decode_section(item).map_err(|msg| invalid(format!("sections[{idx}]: {msg}"), lang))?,
        );
    }

    let errors_arr = require_array(obj, "errors").map_err(|msg| invalid(msg, lang))?;
    let mut errors = Vec::with_capacity(errors_arr.len());
    for (idx, item) in errors_arr.iter().enumerate() {
        errors.push(
            decode_error_card(item)
                .map_err(|msg| invalid(format!("errors[{idx}]: {msg}"), lang))?,
        );
    }

    let source_path = require_str(obj, "sourcePath")
        .map_err(|msg| invalid(msg, lang))?
        .to_owned();

    Ok(WalkthroughPayload {
        format,
        walkthrough,
        title,
        commit,
        head_distance,
        lang: decoded_lang,
        meta,
        preset,
        pr,
        files,
        nav,
        sections,
        errors,
        source_path,
    })
}

fn detect_lang(value: &Value) -> WalkthroughLang {
    match value
        .as_object()
        .and_then(|obj| obj.get("lang"))
        .and_then(Value::as_str)
    {
        Some("fr") => WalkthroughLang::Fr,
        _ => WalkthroughLang::En,
    }
}

fn decode_pr(value: &Value) -> Result<WalkthroughPr, String> {
    let obj = value.as_object().ok_or("`pr` must be an object")?;
    let stats_obj = require_object(obj, "stats")?;
    let stats = WalkthroughStats {
        files: require_u64(stats_obj, "files")?,
        additions: require_u64(stats_obj, "additions")?,
        deletions: require_u64(stats_obj, "deletions")?,
    };
    Ok(WalkthroughPr {
        number: require_u64(obj, "number")?,
        url: require_str(obj, "url")?.to_owned(),
        author: require_str(obj, "author")?.to_owned(),
        state: require_str(obj, "state")?.to_owned(),
        base: require_str(obj, "base")?.to_owned(),
        head: require_str(obj, "head")?.to_owned(),
        commits: require_u64(obj, "commits")?,
        stats,
    })
}

fn decode_file(value: &Value) -> Result<WalkthroughFile, String> {
    let obj = value.as_object().ok_or("file entry must be an object")?;
    let status = decode_file_status(require_str(obj, "status")?)?;
    let why = match obj.get("why") {
        None | Some(Value::Null) => None,
        Some(v) => Some(decode_inline(v, 0)?),
    };
    let diff = match obj.get("diff") {
        None | Some(Value::Null) => None,
        Some(v) => Some(decode_file_diff(v)?),
    };
    Ok(WalkthroughFile {
        path: require_str(obj, "path")?.to_owned(),
        old_path: optional_str(obj, "oldPath")?.map(ToOwned::to_owned),
        status,
        additions: require_u64(obj, "additions")?,
        deletions: require_u64(obj, "deletions")?,
        r#ref: optional_str(obj, "ref")?.map(ToOwned::to_owned),
        why,
        hash: require_str(obj, "hash")?.to_owned(),
        lang: require_str(obj, "lang")?.to_owned(),
        diff,
    })
}

fn decode_file_diff(value: &Value) -> Result<WalkthroughFileDiff, String> {
    let obj = value.as_object().ok_or("`diff` must be an object")?;
    let unified = require_str(obj, "unified")?.to_owned();

    if let Some(omitted_val) = obj.get("contentOmitted") {
        let omitted_str = omitted_val
            .as_str()
            .ok_or("`contentOmitted` must be a string")?;
        let content_omitted = match omitted_str {
            "generated" => ContentOmission::Generated,
            "large" => ContentOmission::Large,
            "referenced" => ContentOmission::Referenced,
            other => return Err(format!("invalid `contentOmitted` value `{other}`")),
        };
        let old_blob = optional_str(obj, "oldBlob")?
            .filter(|s| is_valid_git_sha(s))
            .map(ToOwned::to_owned);
        let new_blob = optional_str(obj, "newBlob")?
            .filter(|s| is_valid_git_sha(s))
            .map(ToOwned::to_owned);
        return Ok(WalkthroughFileDiff::Omitted {
            unified,
            content_omitted,
            old_blob,
            new_blob,
        });
    }

    let new_content = match obj.get("newContent") {
        Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        _ => return Err("missing or invalid `newContent`".to_owned()),
    };
    let old_content = match obj.get("oldContent") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) => Some(Some(s.clone())),
        Some(_) => return Err("`oldContent` must be a string or null".to_owned()),
    };

    Ok(WalkthroughFileDiff::Embedded {
        unified,
        new_content,
        old_content,
    })
}

fn decode_nav_node(value: &Value, depth: usize) -> Result<NavNode, String> {
    if depth > MAX_RECURSION_DEPTH {
        return Err("nav tree exceeds maximum nesting depth".to_owned());
    }
    let obj = value.as_object().ok_or("nav node must be an object")?;
    match require_str(obj, "kind")? {
        "group" => {
            let label = require_str(obj, "label")?.to_owned();
            let children_arr = require_array(obj, "children")?;
            let mut children = Vec::with_capacity(children_arr.len());
            for (idx, child) in children_arr.iter().enumerate() {
                children.push(
                    decode_nav_node(child, depth + 1)
                        .map_err(|msg| format!("children[{idx}]: {msg}"))?,
                );
            }
            Ok(NavNode::Group { label, children })
        }
        "section" => Ok(NavNode::Section {
            label: require_str(obj, "label")?.to_owned(),
            icon: optional_str(obj, "icon")?.map(ToOwned::to_owned),
            r#ref: require_str(obj, "ref")?.to_owned(),
        }),
        "file" => Ok(NavNode::File {
            label: require_str(obj, "label")?.to_owned(),
            r#ref: require_str(obj, "ref")?.to_owned(),
            status: decode_file_status(require_str(obj, "status")?)?,
        }),
        other => Err(format!("invalid nav node kind `{other}`")),
    }
}

fn decode_section(value: &Value) -> Result<WalkthroughSection, String> {
    let obj = value.as_object().ok_or("section must be an object")?;
    let badge = match obj.get("badge") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let b_obj = v.as_object().ok_or("`badge` must be an object")?;
            let tone = match require_str(b_obj, "tone")? {
                "new" => BadgeTone::New,
                "mod" => BadgeTone::Mod,
                "del" => BadgeTone::Del,
                other => return Err(format!("invalid badge tone `{other}`")),
            };
            Some(SectionBadge {
                label: require_str(b_obj, "label")?.to_owned(),
                tone,
            })
        }
    };
    let blocks_arr = require_array(obj, "blocks")?;
    let mut blocks = Vec::with_capacity(blocks_arr.len());
    for (idx, block) in blocks_arr.iter().enumerate() {
        blocks.push(decode_block(block).map_err(|msg| format!("blocks[{idx}]: {msg}"))?);
    }
    Ok(WalkthroughSection {
        id: require_str(obj, "id")?.to_owned(),
        title: require_str(obj, "title")?.to_owned(),
        icon: optional_str(obj, "icon")?.map(ToOwned::to_owned),
        badge,
        file: optional_str(obj, "file")?.map(ToOwned::to_owned),
        related: optional_string_vec(obj, "related")?,
        hash: require_str(obj, "hash")?.to_owned(),
        blocks,
    })
}

fn decode_error_card(value: &Value) -> Result<WalkthroughErrorCard, String> {
    let obj = value.as_object().ok_or("error card must be an object")?;
    Ok(WalkthroughErrorCard {
        code: require_str(obj, "code")?.to_owned(),
        message: require_str(obj, "message")?.to_owned(),
        reference: optional_str(obj, "reference")?.map(ToOwned::to_owned),
        section_id: optional_str(obj, "sectionId")?.map(ToOwned::to_owned),
        line: optional_u64(obj, "line")?,
    })
}
