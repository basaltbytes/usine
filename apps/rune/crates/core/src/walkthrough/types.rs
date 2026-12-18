//! Pure-Rust `@balade/core@0.22.0` (`format: 1 | 2`) walkthrough AST and strict decoder.

mod blocks;
mod decode;
pub use decode::{decode_walkthrough, unwrap_walkthrough_payload};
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

fn decode_file_status(raw: &str) -> Result<FileStatus, String> {
    match raw {
        "A" => Ok(FileStatus::A),
        "M" => Ok(FileStatus::M),
        "D" => Ok(FileStatus::D),
        "R" => Ok(FileStatus::R),
        other => Err(format!("invalid file status `{other}`")),
    }
}
