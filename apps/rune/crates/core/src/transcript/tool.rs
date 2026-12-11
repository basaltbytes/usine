//! Tool call presentation, structured section extraction, burst summaries, and burst spans.

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

use crate::transcript::text::parse_iso_millis;

const FILE_SUBJECT_LIMIT: usize = 56;

/// Display category of a tool call.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ToolCategory {
    Command,
    Read,
    Edit,
    Write,
    Search,
    Agent,
    Tool,
}

/// File operation represented by a file tool call for burst summarization.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FileOperation {
    Read,
    Edit,
    Write,
    Change,
}

/// Normalized activity used to group tool calls in a burst summary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ToolActivity {
    Files {
        operation: FileOperation,
        paths: Vec<String>,
    },
    Command {
        command: Option<String>,
    },
    Search,
    Delegation,
    Tool,
}

/// One structured display section of a tool call's input or output.
#[derive(Clone, Debug, PartialEq)]
pub enum ToolSection {
    Code {
        title: String,
        text: String,
        language: String,
    },
    Text {
        title: String,
        text: String,
    },
    Fields {
        title: String,
        entries: Vec<(String, Value)>,
    },
}

/// Display-ready presentation of a tool call.
#[derive(Clone, Debug, PartialEq)]
pub struct ToolPresentation {
    pub category: ToolCategory,
    pub activity: ToolActivity,
    pub title: String,
    pub name: String,
    pub subject: String,
    pub input_sections: Vec<ToolSection>,
    pub output_sections: Vec<ToolSection>,
    pub patch_first: bool,
}

/// Recorded start event data for a tool call.
#[derive(Clone, Debug, PartialEq)]
pub struct ToolStart {
    pub received_at: String,
    pub input: Value,
}

/// Lifecycle state and recorded output of a tool call.
#[derive(Clone, Debug, PartialEq)]
pub enum ToolState {
    Running,
    Stopped,
    Finished {
        received_at: String,
        output: Value,
    },
    Error {
        received_at: String,
        output: Value,
    },
}

impl ToolState {
    pub fn is_running(&self) -> bool {
        matches!(self, Self::Running)
    }

    pub fn is_error(&self) -> bool {
        matches!(self, Self::Error { .. })
    }

    pub fn output(&self) -> Option<&Value> {
        match self {
            Self::Finished { output, .. } | Self::Error { output, .. } => Some(output),
            Self::Running | Self::Stopped => None,
        }
    }

    pub fn ended_at(&self) -> Option<&str> {
        match self {
            Self::Finished { received_at, .. } | Self::Error { received_at, .. } => {
                Some(received_at.as_str())
            }
            Self::Running | Self::Stopped => None,
        }
    }

    pub fn status_label(&self) -> &'static str {
        match self {
            Self::Running => "Running",
            Self::Stopped => "Stopped",
            Self::Finished { .. } => "Completed",
            Self::Error { .. } => "Error",
        }
    }
}

/// A matched tool call in a transcript attempt and session.
#[derive(Clone, Debug, PartialEq)]
pub struct ToolCallEntry {
    pub key: String,
    pub attempt_id: String,
    pub sequence: u64,
    pub latest_sequence: u64,
    pub received_at: String,
    pub name: String,
    pub start: Option<ToolStart>,
    pub state: ToolState,
}

impl ToolCallEntry {
    pub fn input(&self) -> Option<&Value> {
        self.start.as_ref().map(|s| &s.input)
    }

    pub fn output(&self) -> Option<&Value> {
        self.state.output()
    }

    pub fn present(&self) -> ToolPresentation {
        present_tool(&self.name, self.input(), self.output())
    }

    pub fn start_received_at(&self) -> &str {
        self.start
            .as_ref()
            .map_or(self.received_at.as_str(), |s| s.received_at.as_str())
    }
}

/// Maps a raw tool name to its display [`ToolCategory`].
pub fn tool_category(name: &str) -> ToolCategory {
    match name.to_ascii_lowercase().as_str() {
        "bash" | "powershell" | "shell" | "command" => ToolCategory::Command,
        "read" => ToolCategory::Read,
        "edit" | "file_change" => ToolCategory::Edit,
        "write" => ToolCategory::Write,
        "grep" | "glob" | "find" | "ls" | "web_search" => ToolCategory::Search,
        "subagent" | "agent" | "task" => ToolCategory::Agent,
        _ => ToolCategory::Tool,
    }
}

/// Returns a display label describing what a currently running tool call is doing.
pub fn call_activity_label(presentation: &ToolPresentation) -> String {
    match presentation.category {
        ToolCategory::Command => "Running command".to_owned(),
        ToolCategory::Read => "Reading file".to_owned(),
        ToolCategory::Edit => "Editing file".to_owned(),
        ToolCategory::Write => "Writing file".to_owned(),
        ToolCategory::Search => "Searching".to_owned(),
        ToolCategory::Agent => "Delegating".to_owned(),
        ToolCategory::Tool => format!("Running {}", presentation.title),
    }
}

/// Presents a tool call's raw name, optional input payload, and optional output payload into
/// structured display sections and summary metadata.
pub fn present_tool(
    name: &str,
    input: Option<&Value>,
    output: Option<&Value>,
) -> ToolPresentation {
    let category = tool_category(name);
    let mut view = match category {
        ToolCategory::Command => present_command(name, input, output),
        ToolCategory::Read => present_file(name, input, output, FileOperation::Read, category),
        ToolCategory::Edit => present_file(name, input, output, FileOperation::Edit, category),
        ToolCategory::Write => present_file(name, input, output, FileOperation::Write, category),
        ToolCategory::Search => present_search(name, input, output),
        ToolCategory::Agent => present_agent(name, input, output),
        ToolCategory::Tool => present_generic_tool(name, input, output),
    };
    view.patch_first = view.category == ToolCategory::Edit
        && view
            .output_sections
            .iter()
            .any(|s| matches!(s, ToolSection::Code { language, .. } if language == "diff"));
    view
}

/// Summarizes a burst of tool calls as at most two first-seen activity buckets joined by `" · "`,
/// followed by `" · N more call(s)"` when additional buckets remain, with sentence-case start.
pub fn burst_summary(tools: &[ToolCallEntry]) -> String {
    let activities: Vec<ToolActivity> = tools.iter().map(|t| t.present().activity).collect();
    let mut all_paths: Vec<String> = Vec::new();
    let mut seen_paths: HashSet<String> = HashSet::new();
    for activity in &activities {
        if let ToolActivity::Files { paths, .. } = activity {
            for p in paths {
                if seen_paths.insert(p.clone()) {
                    all_paths.push(p.clone());
                }
            }
        }
    }

    let mut bucket_order: Vec<String> = Vec::new();
    let mut buckets: HashMap<String, Vec<&ToolActivity>> = HashMap::new();
    for activity in &activities {
        let key = activity_key(activity);
        if !buckets.contains_key(&key) {
            bucket_order.push(key.clone());
        }
        buckets.entry(key).or_default().push(activity);
    }

    let mut summaries: Vec<String> = Vec::new();
    for key in bucket_order.iter().take(2) {
        if let Some(calls) = buckets.get(key)
            && let Some(first) = calls.first()
        {
            summaries.push(activity_summary(first, calls, &all_paths));
        }
    }
    let remaining: usize = bucket_order
        .iter()
        .skip(2)
        .filter_map(|key| buckets.get(key).map(Vec::len))
        .sum();
    if remaining > 0 {
        let noun = if remaining == 1 { "call" } else { "calls" };
        summaries.push(format!("{remaining} more {noun}"));
    }

    let joined = summaries.join(" · ");
    capitalize_first(&joined)
}

/// Returns the milliseconds elapsed from the first call's start to the last recorded result,
/// or `None` if no call has completed or the span is under 1 second.
pub fn burst_span(tools: &[ToolCallEntry]) -> Option<u64> {
    let first = tools.first()?;
    let max_end = tools
        .iter()
        .filter_map(|tool| tool.state.ended_at().and_then(parse_iso_millis))
        .max()?;
    let start = parse_iso_millis(first.start_received_at())?;
    let span = max_end - start;
    (span >= 1_000).then_some(span as u64)
}

// ---------------------------------------------------------------------------
// Presenters by tool category
// ---------------------------------------------------------------------------

fn present_command(
    name: &str,
    input: Option<&Value>,
    output: Option<&Value>,
) -> ToolPresentation {
    let request = as_object(input.or(output));
    let result = as_object(output);
    let command = opt_str(request.get("command")).or_else(|| opt_str(result.get("command")));

    let mut input_sections = Vec::new();
    if let Some(cmd) = command {
        input_sections.push(code_section("Command", cmd, "bash"));
    }
    input_sections.extend(fields_section(
        "Options",
        &request,
        &[
            "command",
            "type",
            "id",
            "status",
            "aggregatedOutput",
            "exitCode",
            "durationMs",
            "processId",
            "source",
            "commandActions",
        ],
    ));

    let output_sections = if opt_str(result.get("type")) == Some("commandExecution") {
        let mut sections = content_sections(result.get("aggregatedOutput"), "Output", "text");
        sections.extend(fields_section(
            "Execution",
            &result,
            &[
                "type",
                "id",
                "status",
                "command",
                "cwd",
                "aggregatedOutput",
                "processId",
                "source",
                "commandActions",
            ],
        ));
        sections
    } else {
        content_sections(output, "Output", "text")
    };

    ToolPresentation {
        category: ToolCategory::Command,
        activity: ToolActivity::Command {
            command: command.map(ToOwned::to_owned),
        },
        title: "Command".to_owned(),
        name: name.to_owned(),
        subject: command.unwrap_or("Command details unavailable").to_owned(),
        input_sections,
        output_sections,
        patch_first: false,
    }
}

struct ParsedFileChange {
    path: String,
    diff: String,
    kind_type: String,
}

fn parse_file_changes(value: Option<&Value>) -> Option<Vec<ParsedFileChange>> {
    let arr = value?.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item.as_object()?;
        let path = obj.get("path")?.as_str()?.to_owned();
        let diff = obj.get("diff")?.as_str()?.to_owned();
        let kind_type = obj.get("kind")?.as_object()?.get("type")?.as_str()?.to_owned();
        out.push(ParsedFileChange {
            path,
            diff,
            kind_type,
        });
    }
    Some(out)
}

fn parse_positive_int(value: Option<&Value>) -> Option<u64> {
    let v = value?;
    if let Some(n) = v.as_u64() {
        return (n >= 1).then_some(n);
    }
    if let Some(n) = v.as_i64() {
        return (n >= 1).then_some(n as u64);
    }
    None
}

fn file_language(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".ts")
        || lower.ends_with(".tsx")
        || lower.ends_with(".mts")
        || lower.ends_with(".cts")
    {
        "typescript"
    } else if lower.ends_with(".json") {
        "json"
    } else {
        "text"
    }
}

fn confirmation_sections(output: Option<&Value>) -> Vec<ToolSection> {
    content_sections(output, "Confirmation", "text")
        .into_iter()
        .map(|section| match section {
            ToolSection::Code { title, text, .. } => ToolSection::Text { title, text },
            other => other,
        })
        .collect()
}

fn present_file(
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
            input_sections.push(code_section(&file.path, &file.diff, "diff"));
        }
    }

    let output_sections = if let Some(res_changes) = parse_file_changes(result.get("changes")) {
        res_changes
            .into_iter()
            .map(|f| code_section(&format!("{} · {}", f.path, f.kind_type), &f.diff, "diff"))
            .collect()
    } else if let Some(patch_text) = patch {
        let mut sections = vec![code_section(path.unwrap_or("Changes"), patch_text, "diff")];
        let mut without_details = result.clone();
        without_details.shift_remove("details");
        if !without_details.is_empty() {
            let stripped = Value::Object(without_details);
            sections.extend(confirmation_sections(Some(&stripped)));
        }
        sections.extend(fields_section("Metadata", &result_details, &["patch", "diff"]));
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

fn present_search(
    name: &str,
    input: Option<&Value>,
    output: Option<&Value>,
) -> ToolPresentation {
    let request = as_object(input.or(output));
    let result = as_object(output);
    let action = as_object(request.get("action"));

    let subject = opt_str(request.get("pattern"))
        .or_else(|| opt_str(request.get("query")))
        .or_else(|| opt_str(action.get("query")))
        .or_else(|| opt_str(action.get("url")))
        .or_else(|| opt_str(request.get("path")))
        .unwrap_or("Search details unavailable")
        .to_owned();

    let output_sections = if opt_str(result.get("type")) == Some("webSearch") {
        fields_section("Search", &result, &["type", "id"])
    } else {
        content_sections(output, "Results", "text")
    };

    ToolPresentation {
        category: ToolCategory::Search,
        activity: ToolActivity::Search,
        title: if name.eq_ignore_ascii_case("ls") {
            "List files".to_owned()
        } else {
            "Search".to_owned()
        },
        name: name.to_owned(),
        subject,
        input_sections: fields_section("Search", &request, &["type", "id"]),
        output_sections,
        patch_first: false,
    }
}

fn present_agent(name: &str, input: Option<&Value>, output: Option<&Value>) -> ToolPresentation {
    let request = as_object(input);
    let task = opt_str(request.get("task")).or_else(|| opt_str(request.get("prompt")));
    let subject = opt_str(request.get("description"))
        .or(task)
        .unwrap_or("Delegated task")
        .to_owned();

    let mut input_sections = Vec::new();
    if let Some(t) = task {
        input_sections.push(ToolSection::Text {
            title: "Task".to_owned(),
            text: t.to_owned(),
        });
    }
    input_sections.extend(fields_section("Agent", &request, &["task", "prompt"]));

    let output_sections = content_sections(output, "Report", "text")
        .into_iter()
        .map(|section| match section {
            ToolSection::Code { title, text, .. } => ToolSection::Text { title, text },
            other => other,
        })
        .collect();

    ToolPresentation {
        category: ToolCategory::Agent,
        activity: ToolActivity::Delegation,
        title: "Delegate".to_owned(),
        name: name.to_owned(),
        subject,
        input_sections,
        output_sections,
        patch_first: false,
    }
}

fn mcp_operation(name: &str) -> Option<&str> {
    let after_prefix = name.strip_prefix("mcp__")?;
    let sep = after_prefix.find("__")?;
    if sep == 0 {
        return None;
    }
    let op = &after_prefix[sep + 2..];
    (!op.is_empty()).then_some(op)
}

fn present_generic_tool(
    name: &str,
    input: Option<&Value>,
    output: Option<&Value>,
) -> ToolPresentation {
    let request = as_object(input);
    let result = as_object(output);
    let wrapped = matches!(
        opt_str(request.get("type")),
        Some("mcpToolCall" | "dynamicToolCall")
    ) || matches!(
        opt_str(result.get("type")),
        Some("mcpToolCall" | "dynamicToolCall")
    );

    let args = if wrapped {
        request.get("arguments").or_else(|| result.get("arguments"))
    } else {
        input
    };
    let operation = if wrapped {
        opt_str(request.get("tool")).or_else(|| opt_str(result.get("tool")))
    } else {
        mcp_operation(name)
    };
    let server = opt_str(request.get("server"))
        .or_else(|| opt_str(result.get("server")))
        .or_else(|| opt_str(request.get("namespace")))
        .or_else(|| opt_str(result.get("namespace")));

    let title = match operation {
        Some(op) if !op.is_empty() => op.to_owned(),
        _ => name.to_owned(),
    };
    let display_name = if !wrapped {
        name.to_owned()
    } else if let Some(op) = operation {
        match server {
            Some(srv) => format!("{srv} · {op}"),
            None => op.to_owned(),
        }
    } else {
        name.to_owned()
    };

    let subject = match args {
        Some(Value::Object(obj)) => {
            if obj.len() == 1 {
                "1 parameter".to_owned()
            } else {
                format!("{} parameters", obj.len())
            }
        }
        Some(Value::String(s)) => s.clone(),
        _ => "Tool details".to_owned(),
    };

    let input_sections = content_sections(args, "Parameters", "text");
    let output_sections = if wrapped {
        let mut sections = content_sections(
            result.get("result").or_else(|| result.get("contentItems")),
            "Output",
            "text",
        );
        sections.extend(content_sections(result.get("error"), "Error", "text"));
        sections
    } else {
        content_sections(output, "Output", "text")
    };

    ToolPresentation {
        category: ToolCategory::Tool,
        activity: ToolActivity::Tool,
        title,
        name: display_name,
        subject,
        input_sections,
        output_sections,
        patch_first: false,
    }
}

// ---------------------------------------------------------------------------
// Section extraction helpers
// ---------------------------------------------------------------------------

fn as_object(value: Option<&Value>) -> Map<String, Value> {
    value
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn opt_str(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

fn code_section(title: &str, text: &str, language: &str) -> ToolSection {
    ToolSection::Code {
        title: title.to_owned(),
        text: text.to_owned(),
        language: language.to_owned(),
    }
}

fn field_label(key: &str) -> String {
    if key == "cwd" {
        return "Working directory".to_owned();
    }
    if key == "durationMs" {
        return "Duration (ms)".to_owned();
    }
    let mut words = String::with_capacity(key.len() + 4);
    let mut prev_lower = false;
    for ch in key.chars() {
        if ch == '_' {
            words.push(' ');
            prev_lower = false;
        } else if ch.is_ascii_uppercase() && prev_lower {
            words.push(' ');
            words.push(ch.to_ascii_lowercase());
            prev_lower = false;
        } else {
            words.push(ch.to_ascii_lowercase());
            prev_lower = ch.is_ascii_lowercase();
        }
    }
    capitalize_first(&words)
}

fn fields_section(title: &str, obj: &Map<String, Value>, omitted: &[&str]) -> Vec<ToolSection> {
    let entries: Vec<(String, Value)> = obj
        .iter()
        .filter(|(k, _)| !omitted.contains(&k.as_str()))
        .map(|(k, v)| (field_label(k), v.clone()))
        .collect();
    if entries.is_empty() {
        Vec::new()
    } else {
        vec![ToolSection::Fields {
            title: title.to_owned(),
            entries,
        }]
    }
}

fn text_block_value(value: &Value) -> Option<&str> {
    let obj = value.as_object()?;
    let ty = obj.get("type")?.as_str()?;
    if ty == "text" || ty == "inputText" {
        obj.get("text")?.as_str()
    } else {
        None
    }
}

fn content_sections(value: Option<&Value>, title: &str, language: &str) -> Vec<ToolSection> {
    let Some(val) = value else {
        return Vec::new();
    };
    match val {
        Value::Null => Vec::new(),
        Value::String(s) => vec![code_section(title, s, language)],
        Value::Array(items) => {
            let mut out = Vec::new();
            for block in items {
                if let Some(text) = text_block_value(block) {
                    out.push(code_section(title, text, language));
                } else {
                    out.extend(content_sections(Some(block), title, language));
                }
            }
            out
        }
        Value::Object(map) => {
            let mut sections = Vec::new();
            let mut remaining = Map::new();
            for (k, item) in map {
                if k == "content" && item.is_array() {
                    sections.extend(content_sections(Some(item), title, language));
                } else if matches!(
                    k.as_str(),
                    "text" | "stdout" | "stderr" | "aggregatedOutput" | "message"
                ) {
                    let sub_title = if k == "text" {
                        title.to_owned()
                    } else {
                        field_label(k)
                    };
                    sections.extend(content_sections(Some(item), &sub_title, language));
                } else if k == "error" {
                    sections.extend(content_sections(Some(item), "Error", "text"));
                } else {
                    remaining.insert(k.clone(), item.clone());
                }
            }
            sections.extend(fields_section(title, &remaining, &[]));
            sections
        }
        other => vec![ToolSection::Fields {
            title: title.to_owned(),
            entries: vec![("Value".to_owned(), other.clone())],
        }],
    }
}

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

fn activity_key(activity: &ToolActivity) -> String {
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

fn file_summary(
    operation: FileOperation,
    calls: &[&ToolActivity],
    all_paths: &[String],
) -> String {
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

fn activity_summary(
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
        ToolActivity::Tool => format!("{count} tool call{plural}"),
    }
}

fn capitalize_first(text: &str) -> String {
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
