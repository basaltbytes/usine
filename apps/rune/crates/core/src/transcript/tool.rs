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
    Operation {
        title: String,
        subject: String,
    },
    Tool,
}

/// One structured display section of a tool call's input or output.
#[derive(Clone, Debug, PartialEq)]
pub enum ToolSection {
    Diff {
        title: String,
        path: Option<String>,
        patch: String,
    },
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
    Finished { received_at: String, output: Value },
    Error { received_at: String, output: Value },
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
        "subagent" | "agent" => ToolCategory::Agent,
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
pub fn present_tool(name: &str, input: Option<&Value>, output: Option<&Value>) -> ToolPresentation {
    let category = if name.eq_ignore_ascii_case("task")
        && input.is_some_and(|args| {
            args.get("item").is_none()
                && !matches!(
                    args["type"].as_str(),
                    Some("mcpToolCall" | "dynamicToolCall")
                )
        }) {
        ToolCategory::Agent
    } else {
        tool_category(name)
    };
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
            .any(|s| matches!(s, ToolSection::Diff { .. }));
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

fn present_command(name: &str, input: Option<&Value>, output: Option<&Value>) -> ToolPresentation {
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
        let kind_type = obj
            .get("kind")?
            .as_object()?
            .get("type")?
            .as_str()?
            .to_owned();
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

mod files;
use files::*;
fn present_search(name: &str, input: Option<&Value>, output: Option<&Value>) -> ToolPresentation {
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
        title: "Delegated a task".to_owned(),
        name: name.to_owned(),
        subject,
        input_sections,
        output_sections,
        patch_first: false,
    }
}

mod operation;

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
        .or_else(|| opt_str(result.get("namespace")))
        .or_else(|| {
            name.strip_prefix("mcp__")?
                .split_once("__")
                .map(|(server, _)| server)
        });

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

    let target = operation::subject(server, &title, args);
    let activity = match &target {
        Some(subject) => ToolActivity::Operation {
            title: title.clone(),
            subject: subject.clone(),
        },
        None => ToolActivity::Tool,
    };
    let subject = target.unwrap_or_else(|| match args {
        Some(Value::Object(obj)) => {
            if obj.len() == 1 {
                "1 parameter".to_owned()
            } else {
                format!("{} parameters", obj.len())
            }
        }
        Some(Value::String(s)) => s.clone(),
        _ => "Tool details".to_owned(),
    });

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
        activity,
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

mod summary;
use summary::*;
