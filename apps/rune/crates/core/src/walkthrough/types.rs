//! Pure-Rust `@balade/core@0.22.0` (`format: 1 | 2`) walkthrough AST and strict decoder.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;

const MAX_RECURSION_DEPTH: usize = 64;
const MAX_DIAGRAM_GRID_SIZE: i64 = 64;

/// Chrome language of a compiled walkthrough payload.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WalkthroughLang {
    #[default]
    En,
    Fr,
}

/// Failure decoding a raw JSON step output as a `@balade/core` walkthrough payload.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum WalkthroughDecodeError {
    #[error("unsupported walkthrough payload format {format} (supported formats: 1 and 2)")]
    UnsupportedFormat { format: i64, lang: WalkthroughLang },
    #[error("invalid walkthrough payload: {message}")]
    Invalid {
        message: String,
        lang: WalkthroughLang,
    },
}

impl WalkthroughDecodeError {
    pub fn lang(&self) -> WalkthroughLang {
        match self {
            Self::UnsupportedFormat { lang, .. } | Self::Invalid { lang, .. } => *lang,
        }
    }
}

/// Top-level compiled `@balade/core` walkthrough payload (`format: 1 | 2`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WalkthroughPayload {
    pub format: u8,
    pub walkthrough: u8,
    pub title: String,
    pub commit: String,
    pub head_distance: i64,
    pub lang: WalkthroughLang,
    /// Domain metadata key-value pairs in wire order.
    pub meta: Vec<(String, String)>,
    pub preset: Option<String>,
    pub pr: Option<WalkthroughPr>,
    pub files: Vec<WalkthroughFile>,
    pub nav: Vec<NavNode>,
    pub sections: Vec<WalkthroughSection>,
    pub errors: Vec<WalkthroughErrorCard>,
    pub source_path: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalkthroughStats {
    pub files: u64,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WalkthroughPr {
    pub number: u64,
    pub url: String,
    pub author: String,
    pub state: String,
    pub base: String,
    pub head: String,
    pub commits: u64,
    pub stats: WalkthroughStats,
}

impl WalkthroughPr {
    /// Returns the PR URL only when it is a valid `http://` or `https://` URL.
    pub fn clickable_url(&self) -> Option<&str> {
        is_safe_http_url(&self.url).then_some(self.url.as_str())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum FileStatus {
    A,
    M,
    D,
    R,
}

impl FileStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::A => "A",
            Self::M => "M",
            Self::D => "D",
            Self::R => "R",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NavNode {
    Group {
        label: String,
        children: Vec<NavNode>,
    },
    Section {
        label: String,
        icon: Option<String>,
        r#ref: String,
    },
    File {
        label: String,
        r#ref: String,
        status: FileStatus,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BadgeTone {
    New,
    Mod,
    Del,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SectionBadge {
    pub label: String,
    pub tone: BadgeTone,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WalkthroughSection {
    pub id: String,
    pub title: String,
    pub icon: Option<String>,
    pub badge: Option<SectionBadge>,
    pub file: Option<String>,
    pub related: Vec<String>,
    pub hash: String,
    pub blocks: Vec<Block>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WalkthroughErrorCard {
    pub code: String,
    pub message: String,
    pub reference: Option<String>,
    pub section_id: Option<String>,
    pub line: Option<u64>,
}

/// Recursive rich-text inline node (`@balade/core` `Inline`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Inline {
    Text(String),
    Fragment(Vec<Inline>),
    Code(String),
    Bold(Vec<Inline>),
    Italic(Vec<Inline>),
    Model(String),
    Tag(String),
}

/// Structured markdown node inside a `"md"` block (`@balade/core` `MdNode`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MdNode {
    Paragraph(Vec<Inline>),
    Heading(String),
    List {
        items: Vec<Vec<Inline>>,
        ordered: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CalloutTone {
    Key,
    Warn,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FieldRow {
    pub name: String,
    pub kind: String,
    pub badges: Vec<String>,
    pub tags: Vec<String>,
    pub note: Vec<Inline>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TestKind {
    Unit,
    Tour,
    Http,
}

impl TestKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unit => "unit",
            Self::Tour => "tour",
            Self::Http => "http",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TestCaseItem {
    pub name: String,
    pub kind: TestKind,
    pub r#ref: Option<String>,
    pub scenario: Vec<Inline>,
    pub asserts: Vec<Vec<Inline>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MatrixRow {
    pub label: String,
    pub cells: Vec<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileGroup {
    pub label: String,
    pub paths: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct I18nEntries {
    pub new: Option<u64>,
    pub updated: Option<u64>,
    pub removed: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct I18nRow {
    pub path: String,
    pub status: FileStatus,
    pub lang: Option<String>,
    pub additions: u64,
    pub deletions: u64,
    pub entries: I18nEntries,
    pub note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CardItem {
    pub icon: Option<String>,
    pub title: Option<String>,
    pub body: Vec<Vec<Inline>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PatternItem {
    pub icon: Option<String>,
    pub term: String,
    pub r#ref: Option<String>,
    pub body: Vec<Inline>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DiagramChange {
    New,
    Mod,
    Ctx,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiagramCompartment {
    pub label: String,
    pub rows: Vec<Vec<Inline>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiagramNode {
    pub id: String,
    pub model: String,
    pub nlabel: Option<String>,
    pub change: DiagramChange,
    pub badge: Option<String>,
    pub r#ref: Option<String>,
    pub col: i64,
    pub row: i64,
    pub compartments: Vec<DiagramCompartment>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DiagramEdgeKind {
    New,
    Mod,
    Ctx,
    Derived,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiagramEdge {
    pub from: String,
    pub to: String,
    pub kind: DiagramEdgeKind,
    pub label: Option<String>,
    pub thick: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CodeView {
    Plain,
    Change,
    Diff,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeExpect {
    pub value: String,
    pub mismatch: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeBlock {
    pub file: String,
    pub from: u64,
    pub to: u64,
    pub lang: String,
    pub view: CodeView,
    pub collapsed: bool,
    pub lines: Vec<String>,
    pub changed: Vec<u64>,
    pub mark: Vec<u64>,
    pub expect: Option<CodeExpect>,
}

/// Section content block discriminated by wire `"b"`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Block {
    Md {
        nodes: Vec<MdNode>,
    },
    Callout {
        tone: Option<CalloutTone>,
        body: Vec<Inline>,
    },
    Fields {
        rows: Vec<FieldRow>,
    },
    Method {
        sig: String,
        decorator: Option<String>,
        chips: Vec<String>,
        body: Vec<Inline>,
    },
    Tests {
        items: Vec<TestCaseItem>,
    },
    Matrix {
        head: Vec<String>,
        rows: Vec<MatrixRow>,
    },
    Table {
        head: Vec<Vec<Inline>>,
        rows: Vec<Vec<Vec<Inline>>>,
        first_col_mono: bool,
    },
    Files {
        paths: Vec<String>,
        groups: Vec<FileGroup>,
    },
    I18n {
        rows: Vec<I18nRow>,
        note: Option<Vec<Inline>>,
    },
    Cards {
        cols: u8,
        items: Vec<CardItem>,
    },
    Patterns {
        items: Vec<PatternItem>,
    },
    Attrs {
        items: Vec<String>,
    },
    Diagram {
        intro: Option<Vec<Inline>>,
        hint: Option<Vec<Inline>>,
        nodes: Vec<DiagramNode>,
        edges: Vec<DiagramEdge>,
    },
    Mermaid {
        source: String,
    },
    Fence {
        lang: String,
        source: String,
    },
    Code(CodeBlock),
    /// Unknown or preset-namespaced block kind (e.g. `"evil/kind"`).
    /// Drops all untrusted extra properties and preserves only the `"b"` kind string.
    Preset {
        kind: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ContentOmission {
    Generated,
    Large,
    Referenced,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WalkthroughFileDiff {
    Embedded {
        unified: String,
        new_content: Option<String>,
        /// `None` when `"oldContent"` key was omitted (Format 2 reverse-patch);
        /// `Some(v)` when `"oldContent"` was explicitly present (`null` or string).
        old_content: Option<Option<String>>,
    },
    Omitted {
        unified: String,
        content_omitted: ContentOmission,
        old_blob: Option<String>,
        new_blob: Option<String>,
    },
}

impl WalkthroughFileDiff {
    pub fn unified(&self) -> &str {
        match self {
            Self::Embedded { unified, .. } | Self::Omitted { unified, .. } => unified.as_str(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WalkthroughFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub additions: u64,
    pub deletions: u64,
    pub r#ref: Option<String>,
    pub why: Option<Inline>,
    pub hash: String,
    pub lang: String,
    pub diff: Option<WalkthroughFileDiff>,
}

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

/// Extracts `pr.stats` (`files`, `additions`, `deletions`) from a raw step output without
/// decoding the full walkthrough AST.
pub fn diff_size_from_raw(raw: &Value) -> Option<WalkthroughStats> {
    let stats = unwrap_walkthrough_payload(raw)
        .as_object()?
        .get("pr")?
        .as_object()?
        .get("stats")?
        .as_object()?;
    Some(WalkthroughStats {
        files: stats.get("files")?.as_u64()?,
        additions: stats.get("additions")?.as_u64()?,
        deletions: stats.get("deletions")?.as_u64()?,
    })
}

/// Computes the live commit distance between `payload.commit` and the pull request's current head:
/// - `Some(0)` when the walkthrough is pinned directly to `pr_head`
/// - `Some(payload.head_distance)` when `pr_head` matches the compiled `pr.head`
/// - `None` otherwise (including when `pr_head` or `payload.pr` is absent)
pub fn live_head_distance(pr_head: Option<&str>, payload: &WalkthroughPayload) -> Option<i64> {
    let head = pr_head?;
    let pr = payload.pr.as_ref()?;
    if payload.commit == head {
        Some(0)
    } else if pr.head == head {
        Some(payload.head_distance)
    } else {
        None
    }
}

/// Flattens a slice of [`Inline`] nodes into plain text with no markup interpretation.
pub fn inline_plain_text(inlines: &[Inline]) -> String {
    let mut out = String::new();
    for inline in inlines {
        append_inline_plain_text(inline, &mut out);
    }
    out
}

/// Flattens a single [`Inline`] node into plain text.
pub fn inline_node_plain_text(inline: &Inline) -> String {
    let mut out = String::new();
    append_inline_plain_text(inline, &mut out);
    out
}

fn append_inline_plain_text(inline: &Inline, out: &mut String) {
    match inline {
        Inline::Text(s) | Inline::Code(s) | Inline::Model(s) | Inline::Tag(s) => out.push_str(s),
        Inline::Fragment(items) | Inline::Bold(items) | Inline::Italic(items) => {
            for item in items {
                append_inline_plain_text(item, out);
            }
        }
    }
}

/// Returns `true` only for well-formed `http://` or `https://` URLs with a hostname and no
/// control characters or surrounding whitespace.
pub fn is_safe_http_url(url: &str) -> bool {
    if url.is_empty() || url != url.trim() || url.chars().any(char::is_control) {
        return false;
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return false;
    }
    match reqwest::Url::parse(url) {
        Ok(parsed) => matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some(),
        Err(_) => false,
    }
}

/// Returns `true` when `s` is a valid lowercase hexadecimal git SHA-1 (40 chars) or SHA-256
/// (64 chars) object ID.
pub fn is_valid_git_sha(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64)
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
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

fn invalid(message: impl Into<String>, lang: WalkthroughLang) -> WalkthroughDecodeError {
    WalkthroughDecodeError::Invalid {
        message: message.into(),
        lang,
    }
}

fn require_object<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
) -> Result<&'a Map<String, Value>, String> {
    obj.get(key)
        .and_then(Value::as_object)
        .ok_or_else(|| format!("missing or non-object `{key}`"))
}

fn require_array<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a Vec<Value>, String> {
    obj.get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("missing or non-array `{key}`"))
}

fn require_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a str, String> {
    obj.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing or non-string `{key}`"))
}

fn optional_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>, String> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(format!("`{key}` must be a string")),
    }
}

fn optional_bool(obj: &Map<String, Value>, key: &str) -> Result<bool, String> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err(format!("`{key}` must be a boolean")),
    }
}

fn require_i64(obj: &Map<String, Value>, key: &str) -> Result<i64, String> {
    obj.get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("missing or non-integer `{key}`"))
}

fn require_u64(obj: &Map<String, Value>, key: &str) -> Result<u64, String> {
    obj.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("missing or non-negative-integer `{key}`"))
}

fn optional_u64(obj: &Map<String, Value>, key: &str) -> Result<Option<u64>, String> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .map(Some)
            .ok_or_else(|| format!("`{key}` must be a non-negative integer")),
    }
}

fn require_string_vec(obj: &Map<String, Value>, key: &str) -> Result<Vec<String>, String> {
    let arr = require_array(obj, key)?;
    decode_string_slice(arr, key)
}

fn optional_string_vec(obj: &Map<String, Value>, key: &str) -> Result<Vec<String>, String> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(arr)) => decode_string_slice(arr, key),
        Some(_) => Err(format!("`{key}` must be an array of strings")),
    }
}

fn decode_string_slice(arr: &[Value], key: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let Some(s) = item.as_str() else {
            return Err(format!("`{key}[{idx}]` must be a string"));
        };
        out.push(s.to_owned());
    }
    Ok(out)
}

fn decode_u64_slice(arr: &[Value], key: &str) -> Result<Vec<u64>, String> {
    let mut out = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let Some(n) = item.as_u64() else {
            return Err(format!("`{key}[{idx}]` must be a non-negative integer"));
        };
        out.push(n);
    }
    Ok(out)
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

fn decode_file_status(raw: &str) -> Result<FileStatus, String> {
    match raw {
        "A" => Ok(FileStatus::A),
        "M" => Ok(FileStatus::M),
        "D" => Ok(FileStatus::D),
        "R" => Ok(FileStatus::R),
        other => Err(format!("invalid file status `{other}`")),
    }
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

fn decode_inline(value: &Value, depth: usize) -> Result<Inline, String> {
    if depth > MAX_RECURSION_DEPTH {
        return Err("inline node exceeds maximum nesting depth".to_owned());
    }
    match value {
        Value::String(s) => Ok(Inline::Text(s.clone())),
        Value::Array(items) => Ok(Inline::Fragment(decode_inlines_slice(items, depth + 1)?)),
        Value::Object(obj) => {
            if let Some(v) = obj.get("c") {
                let s = v.as_str().ok_or("inline `c` must be a string")?;
                return Ok(Inline::Code(s.to_owned()));
            }
            if let Some(v) = obj.get("b") {
                let arr = v.as_array().ok_or("inline `b` must be an array")?;
                return Ok(Inline::Bold(decode_inlines_slice(arr, depth + 1)?));
            }
            if let Some(v) = obj.get("i") {
                let arr = v.as_array().ok_or("inline `i` must be an array")?;
                return Ok(Inline::Italic(decode_inlines_slice(arr, depth + 1)?));
            }
            if let Some(v) = obj.get("m") {
                let s = v.as_str().ok_or("inline `m` must be a string")?;
                return Ok(Inline::Model(s.to_owned()));
            }
            if let Some(v) = obj.get("tag") {
                let s = v.as_str().ok_or("inline `tag` must be a string")?;
                return Ok(Inline::Tag(s.to_owned()));
            }
            Err("unknown inline object variant".to_owned())
        }
        _ => Err("inline node must be string, array, or object".to_owned()),
    }
}

fn decode_inlines_slice(arr: &[Value], depth: usize) -> Result<Vec<Inline>, String> {
    let mut out = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        out.push(decode_inline(item, depth).map_err(|msg| format!("[{idx}]: {msg}"))?);
    }
    Ok(out)
}

fn require_inlines(obj: &Map<String, Value>, key: &str) -> Result<Vec<Inline>, String> {
    let arr = require_array(obj, key)?;
    decode_inlines_slice(arr, 0).map_err(|msg| format!("`{key}`{msg}"))
}

fn optional_inlines(obj: &Map<String, Value>, key: &str) -> Result<Option<Vec<Inline>>, String> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(arr)) => decode_inlines_slice(arr, 0)
            .map(Some)
            .map_err(|msg| format!("`{key}`{msg}")),
        Some(_) => Err(format!("`{key}` must be an array")),
    }
}

fn decode_inline_rows(arr: &[Value], key: &str) -> Result<Vec<Vec<Inline>>, String> {
    let mut out = Vec::with_capacity(arr.len());
    for (idx, row) in arr.iter().enumerate() {
        let row_arr = row
            .as_array()
            .ok_or_else(|| format!("`{key}[{idx}]` must be an array"))?;
        out.push(
            decode_inlines_slice(row_arr, 0).map_err(|msg| format!("`{key}[{idx}]`{msg}"))?,
        );
    }
    Ok(out)
}

fn decode_md_node(value: &Value) -> Result<MdNode, String> {
    let obj = value.as_object().ok_or("md node must be an object")?;
    if let Some(p_val) = obj.get("p") {
        let arr = p_val.as_array().ok_or("md `p` must be an array")?;
        return Ok(MdNode::Paragraph(decode_inlines_slice(arr, 0)?));
    }
    if let Some(h_val) = obj.get("h") {
        let s = h_val.as_str().ok_or("md `h` must be a string")?;
        return Ok(MdNode::Heading(s.to_owned()));
    }
    if let Some(list_val) = obj.get("list") {
        let arr = list_val.as_array().ok_or("md `list` must be an array")?;
        let items = decode_inline_rows(arr, "list")?;
        let ordered = optional_bool(obj, "ordered")?;
        return Ok(MdNode::List { items, ordered });
    }
    Err("unknown md node variant".to_owned())
}

fn decode_block(value: &Value) -> Result<Block, String> {
    let obj = value.as_object().ok_or("block must be an object")?;
    let kind = require_str(obj, "b")?;
    match kind {
        "md" => {
            let arr = require_array(obj, "nodes")?;
            let mut nodes = Vec::with_capacity(arr.len());
            for (idx, n) in arr.iter().enumerate() {
                nodes.push(decode_md_node(n).map_err(|msg| format!("nodes[{idx}]: {msg}"))?);
            }
            Ok(Block::Md { nodes })
        }
        "callout" => {
            let tone = match optional_str(obj, "tone")? {
                None => None,
                Some("key") => Some(CalloutTone::Key),
                Some("warn") => Some(CalloutTone::Warn),
                Some(other) => return Err(format!("invalid callout tone `{other}`")),
            };
            let body = require_inlines(obj, "body")?;
            Ok(Block::Callout { tone, body })
        }
        "fields" => {
            let arr = require_array(obj, "rows")?;
            let mut rows = Vec::with_capacity(arr.len());
            for (idx, r) in arr.iter().enumerate() {
                let r_obj = r
                    .as_object()
                    .ok_or_else(|| format!("rows[{idx}] must be an object"))?;
                rows.push(FieldRow {
                    name: require_str(r_obj, "name")?.to_owned(),
                    kind: require_str(r_obj, "kind")?.to_owned(),
                    badges: optional_string_vec(r_obj, "badges")?,
                    tags: optional_string_vec(r_obj, "tags")?,
                    note: require_inlines(r_obj, "note")?,
                });
            }
            Ok(Block::Fields { rows })
        }
        "method" => Ok(Block::Method {
            sig: require_str(obj, "sig")?.to_owned(),
            decorator: optional_str(obj, "decorator")?.map(ToOwned::to_owned),
            chips: optional_string_vec(obj, "chips")?,
            body: require_inlines(obj, "body")?,
        }),
        "tests" => {
            let arr = require_array(obj, "items")?;
            let mut items = Vec::with_capacity(arr.len());
            for (idx, item) in arr.iter().enumerate() {
                let i_obj = item
                    .as_object()
                    .ok_or_else(|| format!("items[{idx}] must be an object"))?;
                let test_kind = match require_str(i_obj, "kind")? {
                    "unit" => TestKind::Unit,
                    "tour" => TestKind::Tour,
                    "http" => TestKind::Http,
                    other => return Err(format!("items[{idx}]: invalid test kind `{other}`")),
                };
                let asserts_arr = require_array(i_obj, "asserts")?;
                items.push(TestCaseItem {
                    name: require_str(i_obj, "name")?.to_owned(),
                    kind: test_kind,
                    r#ref: optional_str(i_obj, "ref")?.map(ToOwned::to_owned),
                    scenario: require_inlines(i_obj, "scenario")?,
                    asserts: decode_inline_rows(asserts_arr, "asserts")?,
                });
            }
            Ok(Block::Tests { items })
        }
        "matrix" => {
            let head = require_string_vec(obj, "head")?;
            let arr = require_array(obj, "rows")?;
            let mut rows = Vec::with_capacity(arr.len());
            for (idx, row) in arr.iter().enumerate() {
                let r_obj = row
                    .as_object()
                    .ok_or_else(|| format!("rows[{idx}] must be an object"))?;
                let cells_arr = require_array(r_obj, "cells")?;
                let mut cells = Vec::with_capacity(cells_arr.len());
                for (c_idx, cell) in cells_arr.iter().enumerate() {
                    let Some(b) = cell.as_bool() else {
                        return Err(format!("rows[{idx}].cells[{c_idx}] must be a boolean"));
                    };
                    cells.push(b);
                }
                rows.push(MatrixRow {
                    label: require_str(r_obj, "label")?.to_owned(),
                    cells,
                });
            }
            Ok(Block::Matrix { head, rows })
        }
        "table" => {
            let head_arr = require_array(obj, "head")?;
            let head = decode_inline_rows(head_arr, "head")?;
            let rows_arr = require_array(obj, "rows")?;
            let mut rows = Vec::with_capacity(rows_arr.len());
            for (r_idx, row) in rows_arr.iter().enumerate() {
                let cells_arr = row
                    .as_array()
                    .ok_or_else(|| format!("rows[{r_idx}] must be an array"))?;
                rows.push(decode_inline_rows(cells_arr, &format!("rows[{r_idx}]"))?);
            }
            let first_col_mono = optional_bool(obj, "firstColMono")?;
            Ok(Block::Table {
                head,
                rows,
                first_col_mono,
            })
        }
        "files" => {
            let paths = require_string_vec(obj, "paths")?;
            let groups = match obj.get("groups") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(arr)) => {
                    let mut out = Vec::with_capacity(arr.len());
                    for (idx, g) in arr.iter().enumerate() {
                        let g_obj = g
                            .as_object()
                            .ok_or_else(|| format!("groups[{idx}] must be an object"))?;
                        out.push(FileGroup {
                            label: require_str(g_obj, "label")?.to_owned(),
                            paths: require_string_vec(g_obj, "paths")?,
                        });
                    }
                    out
                }
                Some(_) => return Err("`groups` must be an array".to_owned()),
            };
            Ok(Block::Files { paths, groups })
        }
        "i18n" => {
            let arr = require_array(obj, "rows")?;
            let mut rows = Vec::with_capacity(arr.len());
            for (idx, row) in arr.iter().enumerate() {
                let r_obj = row
                    .as_object()
                    .ok_or_else(|| format!("rows[{idx}] must be an object"))?;
                let entries_obj = require_object(r_obj, "entries")?;
                rows.push(I18nRow {
                    path: require_str(r_obj, "path")?.to_owned(),
                    status: decode_file_status(require_str(r_obj, "status")?)?,
                    lang: optional_str(r_obj, "lang")?.map(ToOwned::to_owned),
                    additions: require_u64(r_obj, "additions")?,
                    deletions: require_u64(r_obj, "deletions")?,
                    entries: I18nEntries {
                        new: optional_u64(entries_obj, "new")?,
                        updated: optional_u64(entries_obj, "updated")?,
                        removed: optional_u64(entries_obj, "removed")?,
                    },
                    note: optional_str(r_obj, "note")?.map(ToOwned::to_owned),
                });
            }
            let note = optional_inlines(obj, "note")?;
            Ok(Block::I18n { rows, note })
        }
        "cards" => {
            let cols_raw = require_u64(obj, "cols")?;
            let cols = match cols_raw {
                1 => 1u8,
                2 => 2u8,
                3 => 3u8,
                other => return Err(format!("invalid cards `cols` {other}; expected 1, 2, or 3")),
            };
            let arr = require_array(obj, "items")?;
            let mut items = Vec::with_capacity(arr.len());
            for (idx, item) in arr.iter().enumerate() {
                let i_obj = item
                    .as_object()
                    .ok_or_else(|| format!("items[{idx}] must be an object"))?;
                let body_arr = require_array(i_obj, "body")?;
                items.push(CardItem {
                    icon: optional_str(i_obj, "icon")?.map(ToOwned::to_owned),
                    title: optional_str(i_obj, "title")?.map(ToOwned::to_owned),
                    body: decode_inline_rows(body_arr, "body")?,
                });
            }
            Ok(Block::Cards { cols, items })
        }
        "patterns" => {
            let arr = require_array(obj, "items")?;
            let mut items = Vec::with_capacity(arr.len());
            for (idx, item) in arr.iter().enumerate() {
                let i_obj = item
                    .as_object()
                    .ok_or_else(|| format!("items[{idx}] must be an object"))?;
                items.push(PatternItem {
                    icon: optional_str(i_obj, "icon")?.map(ToOwned::to_owned),
                    term: require_str(i_obj, "term")?.to_owned(),
                    r#ref: optional_str(i_obj, "ref")?.map(ToOwned::to_owned),
                    body: require_inlines(i_obj, "body")?,
                });
            }
            Ok(Block::Patterns { items })
        }
        "attrs" => Ok(Block::Attrs {
            items: require_string_vec(obj, "items")?,
        }),
        "diagram" => decode_diagram_block(obj),
        "mermaid" => Ok(Block::Mermaid {
            source: require_str(obj, "source")?.to_owned(),
        }),
        "fence" => Ok(Block::Fence {
            lang: require_str(obj, "lang")?.to_owned(),
            source: require_str(obj, "source")?.to_owned(),
        }),
        "code" => Ok(Block::Code(decode_code_block(obj)?)),
        other => {
            if other.is_empty() {
                Err("block `b` kind must be non-empty".to_owned())
            } else {
                Ok(Block::Preset {
                    kind: other.to_owned(),
                })
            }
        }
    }
}

fn decode_diagram_block(obj: &Map<String, Value>) -> Result<Block, String> {
    let intro = optional_inlines(obj, "intro")?;
    let hint = optional_inlines(obj, "hint")?;

    let nodes_arr = require_array(obj, "nodes")?;
    let mut nodes = Vec::with_capacity(nodes_arr.len());
    for (idx, node) in nodes_arr.iter().enumerate() {
        let n_obj = node
            .as_object()
            .ok_or_else(|| format!("nodes[{idx}] must be an object"))?;
        let change = match require_str(n_obj, "change")? {
            "new" => DiagramChange::New,
            "mod" => DiagramChange::Mod,
            "ctx" => DiagramChange::Ctx,
            other => return Err(format!("nodes[{idx}]: invalid change `{other}`")),
        };
        let comp_arr = require_array(n_obj, "compartments")?;
        let mut compartments = Vec::with_capacity(comp_arr.len());
        for (c_idx, comp) in comp_arr.iter().enumerate() {
            let c_obj = comp
                .as_object()
                .ok_or_else(|| format!("nodes[{idx}].compartments[{c_idx}] must be an object"))?;
            let rows_arr = require_array(c_obj, "rows")?;
            compartments.push(DiagramCompartment {
                label: require_str(c_obj, "label")?.to_owned(),
                rows: decode_inline_rows(rows_arr, "rows")?,
            });
        }
        nodes.push(DiagramNode {
            id: require_str(n_obj, "id")?.to_owned(),
            model: require_str(n_obj, "model")?.to_owned(),
            nlabel: optional_str(n_obj, "nlabel")?.map(ToOwned::to_owned),
            change,
            badge: optional_str(n_obj, "badge")?.map(ToOwned::to_owned),
            r#ref: optional_str(n_obj, "ref")?.map(ToOwned::to_owned),
            col: require_i64(n_obj, "col")?.clamp(0, MAX_DIAGRAM_GRID_SIZE),
            row: require_i64(n_obj, "row")?.clamp(0, MAX_DIAGRAM_GRID_SIZE),
            compartments,
        });
    }

    let edges_arr = require_array(obj, "edges")?;
    let mut edges = Vec::with_capacity(edges_arr.len());
    for (idx, edge) in edges_arr.iter().enumerate() {
        let e_obj = edge
            .as_object()
            .ok_or_else(|| format!("edges[{idx}] must be an object"))?;
        let kind = match require_str(e_obj, "kind")? {
            "new" => DiagramEdgeKind::New,
            "mod" => DiagramEdgeKind::Mod,
            "ctx" => DiagramEdgeKind::Ctx,
            "derived" => DiagramEdgeKind::Derived,
            other => return Err(format!("edges[{idx}]: invalid edge kind `{other}`")),
        };
        edges.push(DiagramEdge {
            from: require_str(e_obj, "from")?.to_owned(),
            to: require_str(e_obj, "to")?.to_owned(),
            kind,
            label: optional_str(e_obj, "label")?.map(ToOwned::to_owned),
            thick: optional_bool(e_obj, "thick")?,
        });
    }

    Ok(Block::Diagram {
        intro,
        hint,
        nodes,
        edges,
    })
}

fn decode_code_block(obj: &Map<String, Value>) -> Result<CodeBlock, String> {
    let view = match require_str(obj, "view")? {
        "plain" => CodeView::Plain,
        "change" => CodeView::Change,
        "diff" => CodeView::Diff,
        other => return Err(format!("invalid code view `{other}`")),
    };
    let changed = decode_u64_slice(require_array(obj, "changed")?, "changed")?;
    let mark = match obj.get("mark") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => decode_u64_slice(arr, "mark")?,
        Some(_) => return Err("`mark` must be an array of integers".to_owned()),
    };
    let expect = match obj.get("expect") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let e_obj = v.as_object().ok_or("`expect` must be an object")?;
            let value = require_str(e_obj, "value")?.to_owned();
            let mismatch = match require_str(e_obj, "status")? {
                "ok" => false,
                "mismatch" => true,
                other => return Err(format!("invalid expect status `{other}`")),
            };
            Some(CodeExpect { value, mismatch })
        }
    };

    Ok(CodeBlock {
        file: require_str(obj, "file")?.to_owned(),
        from: require_u64(obj, "from")?,
        to: require_u64(obj, "to")?,
        lang: require_str(obj, "lang")?.to_owned(),
        view,
        collapsed: optional_bool(obj, "collapsed")?,
        lines: require_string_vec(obj, "lines")?,
        changed,
        mark,
        expect,
    })
}
