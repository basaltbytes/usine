use super::*;

pub(super) fn present_file(
    name: &str,
    input: Option<&Value>,
    output: Option<&Value>,
    action: FileOperation,
    category: ToolCategory,
) -> ToolPresentation {
    let request = as_object(input);
    let result = as_object(output);
    let changes = parse_file_changes(result.get("changes").or_else(|| request.get("changes")));
    let path = opt_str(request.get("path")).or_else(|| opt_str(request.get("file_path")));

    let offset = parse_positive_int(request.get("offset"));
    let limit = parse_positive_int(request.get("limit"));
    let first_line = offset.or_else(|| (!request.contains_key("offset")).then_some(1));

    let range = if action == FileOperation::Read && (offset.is_some() || limit.is_some()) {
        let mut parts = Vec::new();
        if let Some(line) = first_line {
            parts.push(format!("From line {line}"));
        }
        if let Some(lim) = limit {
            let noun = if lim == 1 { "line" } else { "lines" };
            parts.push(format!("up to {lim} {noun}"));
        }
        parts.join(" · ")
    } else {
        String::new()
    };

    let read_subject = {
        let base = path.unwrap_or("File details unavailable");
        if range.is_empty() {
            base.to_owned()
        } else {
            format!("{base} · {range}")
        }
    };

    let result_details = as_object(result.get("details"));
    let patch =
        opt_str(result_details.get("patch")).or_else(|| opt_str(result_details.get("diff")));

    let replacements = extract_replacements(&request);
    let is_file_change = opt_str(result.get("type")) == Some("fileChange")
        || opt_str(request.get("type")) == Some("fileChange");
    let operation = if is_file_change {
        FileOperation::Change
    } else {
        action
    };

    let paths = match &changes {
        Some(files) => files.iter().map(|f| f.path.clone()).collect(),
        None => path.into_iter().map(ToOwned::to_owned).collect(),
    };

    let title = match action {
        FileOperation::Read => "Read file",
        FileOperation::Edit | FileOperation::Change => "Edit file",
        FileOperation::Write => "Write file",
    };

    let subject = if action == FileOperation::Read {
        read_subject
    } else if let Some(p) = path {
        p.to_owned()
    } else if let Some(files) = &changes {
        if files.len() == 1 {
            files[0].path.clone()
        } else {
            format!("{} files", files.len())
        }
    } else {
        "File details unavailable".to_owned()
    };

    let mut omitted = vec![
        "path",
        "file_path",
        "edits",
        "old_string",
        "new_string",
        "content",
        "changes",
        "type",
        "id",
        "status",
    ];
    if action == FileOperation::Read && offset.is_some() {
        omitted.push("offset");
    }
    if action == FileOperation::Read && limit.is_some() {
        omitted.push("limit");
    }

    let lang = file_language(path.unwrap_or(""));
    let mut input_sections = fields_section("Options", &request, &omitted);
    if patch.is_none() {
        for (idx, (old_text, new_text)) in replacements.iter().enumerate() {
            let before_title = if replacements.len() == 1 {
                "Before".to_owned()
            } else {
                format!("Before {}", idx + 1)
            };
            let after_title = if replacements.len() == 1 {
                "After".to_owned()
            } else {
                format!("After {}", idx + 1)
            };
            input_sections.push(code_section(&before_title, old_text, lang));
            input_sections.push(code_section(&after_title, new_text, lang));
        }
    }
    if let Some(content) = opt_str(request.get("content")) {
        input_sections.push(code_section("Content", content, lang));
    }
    if output.is_none()
        && let Some(req_changes) = parse_file_changes(request.get("changes"))
    {
        for file in req_changes {
            input_sections.push(ToolSection::Diff {
                title: file.path.clone(),
                path: Some(file.path),
                patch: file.diff,
            });
        }
    }

    let output_sections = if let Some(res_changes) = parse_file_changes(result.get("changes")) {
        res_changes
            .into_iter()
            .map(|file| ToolSection::Diff {
                title: format!("{} · {}", file.path, file.kind_type),
                path: Some(file.path),
                patch: file.diff,
            })
            .collect()
    } else if let Some(patch_text) = patch {
        let mut sections = vec![ToolSection::Diff {
            title: path.unwrap_or("Changes").to_owned(),
            path: path.map(ToOwned::to_owned),
            patch: patch_text.to_owned(),
        }];
        let mut without_details = result.clone();
        without_details.shift_remove("details");
        if !without_details.is_empty() {
            let stripped = Value::Object(without_details);
            sections.extend(confirmation_sections(Some(&stripped)));
        }
        sections.extend(fields_section(
            "Metadata",
            &result_details,
            &["patch", "diff"],
        ));
        sections
    } else if action == FileOperation::Read {
        content_sections(output, path.unwrap_or("Output"), lang)
    } else {
        confirmation_sections(output)
    };

    ToolPresentation {
        category,
        activity: ToolActivity::Files { operation, paths },
        title: title.to_owned(),
        name: name.to_owned(),
        subject,
        input_sections,
        output_sections,
        patch_first: false,
    }
}

fn extract_replacements(request: &Map<String, Value>) -> Vec<(String, String)> {
    if let Some(edits) = request.get("edits").and_then(Value::as_array) {
        let parsed: Option<Vec<(String, String)>> = edits
            .iter()
            .map(|entry| {
                let obj = entry.as_object()?;
                let old_text = obj.get("oldText")?.as_str()?.to_owned();
                let new_text = obj.get("newText")?.as_str()?.to_owned();
                Some((old_text, new_text))
            })
            .collect();
        if let Some(list) = parsed {
            return list;
        }
    }
    if let (Some(old_str), Some(new_str)) = (
        opt_str(request.get("old_string")),
        opt_str(request.get("new_string")),
    ) {
        return vec![(old_str.to_owned(), new_str.to_owned())];
    }
    Vec::new()
}
