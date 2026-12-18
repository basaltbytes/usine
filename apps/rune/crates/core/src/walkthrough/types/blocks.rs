use super::{
    Block, CalloutTone, CardItem, CodeBlock, CodeExpect, CodeView, DiagramChange,
    DiagramCompartment, DiagramEdge, DiagramEdgeKind, DiagramNode, FieldRow, FileGroup,
    I18nEntries, I18nRow, Inline, MAX_DIAGRAM_GRID_SIZE, MAX_RECURSION_DEPTH, MatrixRow, MdNode,
    PatternItem, TestCaseItem, TestKind, decode_file_status, decode_u64_slice,
    optional_bool, optional_str, optional_string_vec, optional_u64, require_array, require_i64,
    require_object, require_str, require_string_vec, require_u64,
};
use serde_json::{Map, Value};

pub(super) fn decode_inline(value: &Value, depth: usize) -> Result<Inline, String> {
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

pub(super) fn decode_block(value: &Value) -> Result<Block, String> {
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
