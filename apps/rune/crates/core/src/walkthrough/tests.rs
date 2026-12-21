use std::collections::{BTreeMap, HashMap};

use serde_json::{Value, json};

use super::*;

fn sample_blocks_json(hostile: &str) -> Value {
    let md_block = json!({
        "b": "md",
        "nodes": [
            {
                "p": [
                    "Plain ",
                    ["frag ", { "c": "code()" }],
                    " ",
                    { "b": ["bold ", { "i": ["nested italic"] }] },
                    " ",
                    { "m": "res.partner" },
                    " ",
                    { "tag": "v2" },
                    " ",
                    hostile
                ]
            },
            { "h": "Subheading" },
            {
                "list": [
                    ["Item ", { "c": "one" }],
                    ["Item ", { "b": ["two"] }]
                ],
                "ordered": true
            }
        ]
    });
    let callout_block = json!({
        "b": "callout",
        "tone": "warn",
        "body": ["Careful: ", hostile]
    });
    let fields_block = json!({
        "b": "fields",
        "rows": [
            {
                "name": "state",
                "kind": "Selection",
                "badges": ["required"],
                "tags": ["index"],
                "note": ["Tracks ", { "c": "workflow" }]
            }
        ]
    });
    let method_block = json!({
        "b": "method",
        "sig": "fn decode(raw: &Value) -> Result<Payload>",
        "decorator": "@api.model",
        "chips": ["pure", "strict"],
        "body": ["Parses payload."]
    });
    let tests_block = json!({
        "b": "tests",
        "items": [
            {
                "name": "test_roundtrip",
                "kind": "unit",
                "ref": "sec-two",
                "scenario": ["Given ", { "c": "format: 2" }],
                "asserts": [["Decodes cleanly"], ["Keeps ", { "b": ["order"] }]]
            },
            {
                "name": "test_tour",
                "kind": "tour",
                "scenario": ["Walk UI"],
                "asserts": []
            },
            {
                "name": "test_http",
                "kind": "http",
                "scenario": ["Call endpoint"],
                "asserts": []
            }
        ]
    });
    let matrix_block = json!({
        "b": "matrix",
        "head": ["Read", "Write"],
        "rows": [
            { "label": "Reader", "cells": [true, false] },
            { "label": "Admin", "cells": [true, true] }
        ]
    });
    let table_block = json!({
        "b": "table",
        "head": [["Key"], ["Value"]],
        "rows": [
            [[{ "c": "format" }], ["2"]]
        ],
        "firstColMono": true
    });
    let files_block = json!({
        "b": "files",
        "groups": [
            { "label": "Primary", "paths": ["src/reader.ts"] }
        ],
        "paths": ["src/new_name.rs", "missing/ignored.rs"]
    });
    let i18n_block = json!({
        "b": "i18n",
        "rows": [
            {
                "path": "i18n/fr.po",
                "status": "M",
                "lang": "fr",
                "additions": 10,
                "deletions": 2,
                "entries": { "new": 4, "updated": 1, "removed": 0 },
                "note": "Updated headings"
            }
        ],
        "note": ["Generated from ", { "c": "pot" }]
    });
    let cards_block = json!({
        "b": "cards",
        "cols": 2,
        "items": [
            {
                "icon": "check",
                "title": "Safe",
                "body": [["No raw HTML."]]
            }
        ]
    });
    let patterns_block = json!({
        "b": "patterns",
        "items": [
            {
                "icon": "shield",
                "term": "Boundary decoding",
                "ref": "sec-two",
                "body": ["Validate once at the edge."]
            }
        ]
    });
    let attrs_block = json!({
        "b": "attrs",
        "items": ["readonly", "required"]
    });
    let diagram_block = json!({
        "b": "diagram",
        "intro": ["Model graph"],
        "hint": ["Click nodes"],
        "nodes": [
            {
                "id": "n1",
                "model": "sale.order",
                "nlabel": "Order",
                "change": "mod",
                "badge": "MOD",
                "ref": "sec-two",
                "col": 0,
                "row": 0,
                "compartments": [
                    { "label": "Fields", "rows": [[{ "c": "total" }]] }
                ]
            },
            {
                "id": "n2",
                "model": "sale.line",
                "change": "new",
                "col": 1,
                "row": 0,
                "compartments": []
            }
        ],
        "edges": [
            { "from": "n1", "to": "n2", "kind": "derived", "label": "lines", "thick": true }
        ]
    });
    let mermaid_block = json!({
        "b": "mermaid",
        "source": "flowchart TD\n  A[Start] --> B[End]"
    });
    let fence_block = json!({
        "b": "fence",
        "lang": "rust",
        "source": "fn main() {}"
    });
    let code_block = json!({
        "b": "code",
        "file": "src/reader.ts",
        "from": 10,
        "to": 12,
        "lang": "typescript",
        "view": "diff",
        "collapsed": true,
        "lines": ["const a = 1;", "const b = 3;", "const c = 4;"],
        "changed": [11],
        "mark": [10, 11],
        "expect": { "value": "const b = 3;", "status": "ok" }
    });
    let preset_block = json!({
        "b": "evil/kind",
        "html": hostile,
        "src": "https://evil.example/preset.png"
    });
    Value::Array(vec![
        md_block,
        callout_block,
        fields_block,
        method_block,
        tests_block,
        matrix_block,
        table_block,
        files_block,
        i18n_block,
        cards_block,
        patterns_block,
        attrs_block,
        diagram_block,
        mermaid_block,
        fence_block,
        code_block,
        preset_block,
    ])
}

fn sample_full_payload_json() -> Value {
    let hostile = r#"<script>window.hostileRan = true</script><img src="https://evil.example/a.png" onerror="window.hostileRan = true"><a href="javascript:alert(1)">link</a>"#;
    let files = json!([
        {
            "path": "src/reader.ts",
            "status": "M",
            "additions": 1,
            "deletions": 1,
            "ref": "sec-all",
            "why": ["Keep ", { "c": "reader" }, " pure"],
            "hash": "hash-reader",
            "lang": "typescript",
            "diff": {
                "unified": "@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;\n",
                "newContent": "const a = 1;\nconst b = 3;\nconst c = 4;\n"
            }
        },
        {
            "path": "src/new_name.rs",
            "oldPath": "src/old_name.rs",
            "status": "R",
            "additions": 1,
            "deletions": 1,
            "hash": "hash-renamed",
            "lang": "rust",
            "diff": {
                "unified": "@@ -1,2 +1,2 @@\n-old\n+new\n keep\n",
                "contentOmitted": "referenced",
                "oldBlob": "1".repeat(40),
                "newBlob": "2".repeat(40)
            }
        },
        {
            "path": "assets/logo.png",
            "status": "A",
            "additions": 0,
            "deletions": 0,
            "hash": "hash-bin",
            "lang": "binary",
            "diff": null
        }
    ]);
    let sections = json!([
        {
            "id": "sec-all",
            "title": "All Blocks",
            "icon": "code",
            "badge": { "label": "NEW", "tone": "new" },
            "file": "src/reader.ts",
            "related": ["sec-two"],
            "hash": "sec-hash-1",
            "blocks": sample_blocks_json(hostile)
        },
        {
            "id": "sec-two",
            "title": "Follow-up",
            "badge": { "label": "DEL", "tone": "del" },
            "hash": "sec-hash-2",
            "blocks": []
        }
    ]);
    json!({
        "format": 2,
        "walkthrough": 1,
        "title": format!("Walkthrough {hostile}"),
        "commit": "a".repeat(40),
        "headDistance": 2,
        "lang": "en",
        "meta": {
            "zeta": "first",
            "alpha": "second",
            "hostile": hostile
        },
        "preset": "odoo",
        "pr": {
            "number": 42,
            "url": "https://github.com/basaltbytes/usine/pull/42",
            "author": "usine-bot",
            "state": "open",
            "base": "b".repeat(40),
            "head": "c".repeat(40),
            "commits": 3,
            "stats": { "files": 3, "additions": 14, "deletions": 5 }
        },
        "files": files,
        "nav": [
            {
                "kind": "group",
                "label": "Core",
                "children": [
                    { "kind": "section", "label": "All blocks", "icon": "layers", "ref": "sec-all" },
                    { "kind": "file", "label": "reader.ts", "ref": "src/reader.ts", "status": "M" }
                ]
            },
            { "kind": "section", "label": "Follow-up", "ref": "sec-two" }
        ],
        "sections": sections,
        "errors": [
            {
                "code": "BROKEN_REF",
                "message": hostile,
                "reference": "javascript:alert(1)",
                "sectionId": "sec-all",
                "line": 42
            }
        ],
        "sourcePath": ".balade/reader.md"
    })
}

#[test]
fn unwraps_envelope_decodes_all_blocks_and_preserves_hostile_text_and_meta_order() {
    let bare = sample_full_payload_json();
    let wrapped = json!({
        "payload": bare,
        "source": "# Markdoc source\n"
    });

    assert_eq!(unwrap_walkthrough_payload(&wrapped), &bare);
    assert_eq!(unwrap_walkthrough_payload(&bare), &bare);

    let payload = decode_walkthrough(&wrapped).expect("decode wrapped");
    let payload_bare = decode_walkthrough(&bare).expect("decode bare");
    assert_eq!(payload, payload_bare);

    assert_eq!(payload.format, 2);
    assert_eq!(payload.walkthrough, 1);
    assert_eq!(payload.lang, WalkthroughLang::En);
    assert_eq!(payload.source_path, ".balade/reader.md");
    assert_eq!(payload.preset.as_deref(), Some("odoo"));

    // Meta preserves exact wire insertion order.
    let meta_keys: Vec<&str> = payload.meta.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(meta_keys, vec!["zeta", "alpha", "hostile"]);
    assert!(payload.meta[2].1.contains("<script>"));

    // All 16 core blocks + Preset fallback decoded cleanly.
    let blocks = &payload.sections[0].blocks;
    assert_eq!(blocks.len(), 17);
    assert!(matches!(&blocks[0], Block::Md { nodes } if nodes.len() == 3));
    assert!(matches!(
        &blocks[1],
        Block::Callout {
            tone: Some(CalloutTone::Warn),
            ..
        }
    ));
    assert!(matches!(&blocks[2], Block::Fields { rows } if rows.len() == 1));
    assert!(matches!(
        &blocks[3],
        Block::Method {
            decorator: Some(dec),
            chips,
            ..
        } if dec == "@api.model" && chips == &["pure", "strict"]
    ));
    assert!(matches!(&blocks[4], Block::Tests { items } if items.len() == 3));
    assert!(
        matches!(&blocks[5], Block::Matrix { head, rows } if head.len() == 2 && rows.len() == 2)
    );
    assert!(matches!(
        &blocks[6],
        Block::Table {
            first_col_mono: true,
            ..
        }
    ));
    assert!(
        matches!(&blocks[7], Block::Files { paths, groups } if paths.len() == 2 && groups.len() == 1)
    );
    assert!(matches!(&blocks[8], Block::I18n { rows, note: Some(_) } if rows.len() == 1));
    assert!(matches!(&blocks[9], Block::Cards { cols: 2, items } if items.len() == 1));
    assert!(matches!(&blocks[10], Block::Patterns { items } if items.len() == 1));
    assert!(matches!(&blocks[11], Block::Attrs { items } if items == &["readonly", "required"]));
    assert!(
        matches!(&blocks[12], Block::Diagram { nodes, edges, .. } if nodes.len() == 2 && edges.len() == 1)
    );
    assert!(matches!(&blocks[13], Block::Mermaid { .. }));
    assert!(matches!(&blocks[14], Block::Fence { lang, .. } if lang == "rust"));
    assert!(matches!(
        &blocks[15],
        Block::Code(CodeBlock {
            view: CodeView::Diff,
            collapsed: true,
            expect: Some(CodeExpect {
                mismatch: false,
                ..
            }),
            ..
        })
    ));
    // Unknown preset keeps ONLY the `b` kind name and drops untrusted `html`/`src` keys.
    assert_eq!(
        blocks[16],
        Block::Preset {
            kind: "evil/kind".to_owned()
        }
    );

    // Check all 7 Inline variants flattened cleanly via inline_plain_text.
    if let Block::Md { nodes } = &blocks[0]
        && let MdNode::Paragraph(inlines) = &nodes[0]
    {
        let text = inline_plain_text(inlines);
        assert!(text.contains("Plain frag code() bold nested italic res.partner v2"));
        assert!(text.contains("<script>window.hostileRan = true</script>"));
    } else {
        panic!("expected Md paragraph");
    }

    // Format 2 omitted oldContent decodes as `old_content: None`.
    assert!(matches!(
        &payload.files[0].diff,
        Some(WalkthroughFileDiff::Embedded {
            old_content: None,
            new_content: Some(_),
            ..
        })
    ));
    assert!(matches!(
        &payload.files[1].diff,
        Some(WalkthroughFileDiff::Omitted {
            content_omitted: ContentOmission::Referenced,
            ..
        })
    ));
    assert!(payload.files[2].diff.is_none());

    // Stats & head distance helpers.
    assert_eq!(
        diff_size_from_raw(&wrapped),
        Some(WalkthroughStats {
            files: 3,
            additions: 14,
            deletions: 5
        })
    );
    assert_eq!(live_head_distance(Some(&"a".repeat(40)), &payload), Some(0));
    assert_eq!(live_head_distance(Some(&"c".repeat(40)), &payload), Some(2));
    assert_eq!(live_head_distance(Some(&"d".repeat(40)), &payload), None);
    assert_eq!(live_head_distance(None, &payload), None);
}

#[test]
fn decodes_format_1_and_reports_unsupported_format_preserving_french_lang() {
    let mut format1 = sample_full_payload_json();
    format1["format"] = json!(1);
    format1["lang"] = json!("fr");
    format1["files"][0]["diff"]["oldContent"] = json!("const a = 1;\nconst b = 2;\nconst c = 4;\n");

    let decoded = decode_walkthrough(&format1).expect("format 1 decodes");
    assert_eq!(decoded.format, 1);
    assert_eq!(decoded.lang, WalkthroughLang::Fr);
    assert!(matches!(
        &decoded.files[0].diff,
        Some(WalkthroughFileDiff::Embedded {
            old_content: Some(Some(_)),
            ..
        })
    ));

    let unsupported = json!({
        "payload": {
            "format": 9,
            "lang": "fr",
            "title": "Future"
        },
        "source": ""
    });
    assert_eq!(
        decode_walkthrough(&unsupported),
        Err(WalkthroughDecodeError::UnsupportedFormat {
            format: 9,
            lang: WalkthroughLang::Fr,
        })
    );

    let invalid_fr = json!({
        "format": 2,
        "lang": "fr",
        "walkthrough": 1
    });
    let err = decode_walkthrough(&invalid_fr).expect_err("missing fields fail");
    assert_eq!(err.lang(), WalkthroughLang::Fr);
    assert!(matches!(err, WalkthroughDecodeError::Invalid { .. }));
}

#[test]
fn validates_safe_http_urls() {
    assert!(is_safe_http_url(
        "https://github.com/basaltbytes/usine/pull/42"
    ));
    assert!(is_safe_http_url("http://localhost:3000/pr/1"));
    assert!(!is_safe_http_url("javascript:alert(1)"));
    assert!(!is_safe_http_url(
        "data:text/html,<script>alert(1)</script>"
    ));
    assert!(!is_safe_http_url("https://"));
    assert!(!is_safe_http_url(" https://github.com/a/b"));
    assert!(!is_safe_http_url("https://github.com/a\nb"));
    assert!(!is_safe_http_url(""));
}

#[test]
fn sha256_hex_matches_nist_and_github_anchor_vectors() {
    assert_eq!(
        sha256_hex(""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        sha256_hex("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        sha256_hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );
    assert_eq!(
        sha256_hex("src/reader.ts"),
        "f001cb9a1f05bafde7fad2a8ee1f61e63fde31a7ab69119ccb8405a0a79b6e3a"
    );
}

#[test]
fn applies_unified_patch_forward_reverse_and_no_newline_cases() {
    let old = "line1\nline2\nline3\nline4\nline5\n";
    let new = "line1\nline2-edited\nline3\nline4\nline5\nline6\n";
    let unified = "\
--- a/file.txt
+++ b/file.txt
@@ -1,5 +1,6 @@
 line1
-line2
+line2-edited
 line3
 line4
 line5
+line6
";

    assert_eq!(
        apply_unified_patch(old, unified, false).expect("forward"),
        new
    );
    assert_eq!(
        apply_unified_patch(new, unified, true).expect("reverse"),
        old
    );

    // Mismatched content is strictly rejected.
    assert!(apply_unified_patch("wrong\ncontent\n", unified, false).is_err());

    // No-newline-at-EOF on new side (old had trailing newline, new does not).
    let old_nl = "alpha\nbeta\n";
    let new_no_nl = "alpha\ngamma";
    let no_nl_patch = "\
@@ -1,2 +1,2 @@
 alpha
-beta
+gamma
\\ No newline at end of file
";
    assert_eq!(
        apply_unified_patch(old_nl, no_nl_patch, false).expect("forward no-nl"),
        new_no_nl
    );
    assert_eq!(
        apply_unified_patch(new_no_nl, no_nl_patch, true).expect("reverse no-nl"),
        old_nl
    );

    // No-newline-at-EOF on both sides.
    let old_no_nl = "alpha\nbeta";
    let both_no_nl = "\
@@ -1,2 +1,2 @@
 alpha
-beta
\\ No newline at end of file
+gamma
\\ No newline at end of file
";
    assert_eq!(
        apply_unified_patch(old_no_nl, both_no_nl, false).expect("forward both no-nl"),
        new_no_nl
    );
    assert_eq!(
        apply_unified_patch(new_no_nl, both_no_nl, true).expect("reverse both no-nl"),
        old_no_nl
    );
}

#[test]
fn resolves_file_contents_across_embedded_omitted_loadable_and_failed_states() {
    let payload = decode_walkthrough(&sample_full_payload_json()).expect("decode");

    // 1. Format 2 embedded file with omitted `oldContent` reconstructs `old` via reverse patch.
    let resolved_embedded = resolve_file_contents(&payload.files[0], None, false);
    assert_eq!(
        resolved_embedded,
        FileContentResolution::Whole {
            old: Some("const a = 1;\nconst b = 2;\nconst c = 4;\n".to_owned()),
            new: Some("const a = 1;\nconst b = 3;\nconst c = 4;\n".to_owned()),
        }
    );

    // 2. Referenced omitted file returns Loadable before blob load, Whole after blob load,
    //    and LeftOut(Unavailable) if blob fetch fails.
    assert_eq!(
        resolve_file_contents(&payload.files[1], None, false),
        FileContentResolution::Loadable {
            blob: "2".repeat(40),
            fallback: OmissionReason::Referenced,
        }
    );
    assert_eq!(
        resolve_file_contents(&payload.files[1], Some("new\nkeep\n"), false),
        FileContentResolution::Whole {
            old: Some("old\nkeep\n".to_owned()),
            new: Some("new\nkeep\n".to_owned()),
        }
    );
    assert_eq!(
        resolve_file_contents(&payload.files[1], None, true),
        FileContentResolution::LeftOut(OmissionReason::Unavailable)
    );

    // 3. Added omitted file reconstructs directly from hunks without needing blob fetch.
    let added_omitted = WalkthroughFile {
        path: "src/added.rs".to_owned(),
        old_path: None,
        status: FileStatus::A,
        additions: 2,
        deletions: 0,
        r#ref: None,
        why: None,
        hash: "h".to_owned(),
        lang: "rust".to_owned(),
        diff: Some(WalkthroughFileDiff::Omitted {
            unified: "@@ -0,0 +1,2 @@\n+fn a() {}\n+fn b() {}\n".to_owned(),
            content_omitted: ContentOmission::Referenced,
            old_blob: None,
            new_blob: Some("3".repeat(40)),
        }),
    };
    assert_eq!(
        resolve_file_contents(&added_omitted, None, false),
        FileContentResolution::Whole {
            old: None,
            new: Some("fn a() {}\nfn b() {}\n".to_owned()),
        }
    );
}

fn assert_split_cells_match_unified_rows(unified: &[UnifiedDiffRow], split: &[SplitDiffRow]) {
    for row in split {
        let SplitDiffRow::Pair { left, right } = row else {
            continue;
        };
        for cell in left.iter().chain(right) {
            let (kind, text) = match &unified[cell.unified_index] {
                UnifiedDiffRow::Context { text, .. } => (SplitCellKind::Context, text),
                UnifiedDiffRow::Removed { text, .. } => (SplitCellKind::Removed, text),
                UnifiedDiffRow::Added { text, .. } => (SplitCellKind::Added, text),
                other => panic!("split cell {cell:?} points to {other:?}"),
            };
            assert_eq!((cell.kind, &cell.text), (kind, text));
        }
    }
}

#[test]
fn builds_unified_and_split_rows_with_utf8_word_diff_and_gap_expansion() {
    let mut old_lines = Vec::new();
    let mut new_lines = Vec::new();
    for i in 1..=20 {
        if i == 8 {
            old_lines.push("let msg = \"héllo world 🎉\";".to_owned());
            new_lines.push("let msg = \"héllo rust 🎉\";".to_owned());
        } else if i == 9 {
            old_lines.push("let extra_removed = true;".to_owned());
        } else {
            old_lines.push(format!("line {i}"));
            new_lines.push(format!("line {i}"));
        }
    }
    let old_text = format!("{}\n", old_lines.join("\n"));
    let new_text = format!("{}\n", new_lines.join("\n"));
    let unified = "\
@@ -7,4 +7,3 @@
 line 7
-let msg = \"héllo world 🎉\";
-let extra_removed = true;
+let msg = \"héllo rust 🎉\";
 line 10
";

    let resolution = FileContentResolution::Whole {
        old: Some(old_text),
        new: Some(new_text),
    };

    // Unexpanded: leading gap (lines 1..=6, gap 0) and trailing gap (lines 11..=20, gap 1).
    let (u_rows, s_rows) = build_file_diff_rows(unified, &resolution, &HashMap::new());
    assert_split_cells_match_unified_rows(&u_rows, &s_rows);
    assert!(matches!(
        &u_rows[0],
        UnifiedDiffRow::HunkGap(HunkGap {
            gap_index: 0,
            old_start: 1,
            old_end: 6,
            hidden_lines: 6,
            can_expand: true,
            ..
        })
    ));
    assert!(matches!(
        u_rows.last(),
        Some(UnifiedDiffRow::HunkGap(HunkGap {
            gap_index: 1,
            hidden_lines: 10,
            can_expand: true,
            ..
        }))
    ));

    // Verify UTF-8 word-diff highlight spans slice exact changed substrings (`world` vs `rust`).
    let removed_msg = u_rows
        .iter()
        .find_map(|r| match r {
            UnifiedDiffRow::Removed {
                text, highlights, ..
            } if text.contains("héllo") => Some((text.as_str(), highlights.as_slice())),
            _ => None,
        })
        .expect("removed utf8 line");
    assert_eq!(removed_msg.1.len(), 1);
    let (rs, re) = removed_msg.1[0];
    assert!(removed_msg.0.is_char_boundary(rs) && removed_msg.0.is_char_boundary(re));
    assert_eq!(&removed_msg.0[rs..re], "world");

    let added_msg = u_rows
        .iter()
        .find_map(|r| match r {
            UnifiedDiffRow::Added {
                text, highlights, ..
            } if text.contains("héllo") => Some((text.as_str(), highlights.as_slice())),
            _ => None,
        })
        .expect("added utf8 line");
    assert_eq!(added_msg.1.len(), 1);
    let (as_, ae) = added_msg.1[0];
    assert!(added_msg.0.is_char_boundary(as_) && added_msg.0.is_char_boundary(ae));
    assert_eq!(&added_msg.0[as_..ae], "rust");

    // Verify split diff pairs the first removed/added line and leaves right = None for the second removed line.
    let pairs: Vec<&SplitDiffRow> = s_rows
        .iter()
        .filter(|r| matches!(r, SplitDiffRow::Pair { .. }))
        .collect();
    assert_eq!(pairs.len(), 4); // line 7 ctx, msg pair, extra_removed/None, line 10 ctx
    assert!(matches!(
        pairs[2],
        SplitDiffRow::Pair {
            left: Some(SplitCell {
                kind: SplitCellKind::Removed,
                ..
            }),
            right: None,
        }
    ));

    // Expand gap 0 by top=2, bottom=2 (leaves 2 hidden lines: 3..=4), and gap 1 with all=true.
    let mut expansions = HashMap::new();
    expansions.insert(
        0,
        GapExpansion {
            top: 2,
            bottom: 2,
            all: false,
        },
    );
    expansions.insert(
        1,
        GapExpansion {
            top: 0,
            bottom: 0,
            all: true,
        },
    );
    let (expanded_u, expanded_s) = build_file_diff_rows(unified, &resolution, &expansions);
    assert_split_cells_match_unified_rows(&expanded_u, &expanded_s);
    assert!(matches!(
        &expanded_u[0],
        UnifiedDiffRow::Context {
            old_line: 1,
            new_line: 1,
            text,
        } if text == "line 1"
    ));
    assert!(matches!(
        &expanded_u[1],
        UnifiedDiffRow::Context {
            old_line: 2,
            new_line: 2,
            ..
        }
    ));
    assert!(matches!(
        &expanded_u[2],
        UnifiedDiffRow::HunkGap(HunkGap {
            gap_index: 0,
            old_start: 3,
            old_end: 4,
            hidden_lines: 2,
            can_expand: true,
            ..
        })
    ));
    assert!(matches!(
        &expanded_u[3],
        UnifiedDiffRow::Context {
            old_line: 5,
            new_line: 5,
            ..
        }
    ));
    assert!(matches!(
        &expanded_u[4],
        UnifiedDiffRow::Context {
            old_line: 6,
            new_line: 6,
            ..
        }
    ));
    // Gap 1 was fully expanded so no HunkGap remains at the tail.
    assert!(matches!(
        expanded_u.last(),
        Some(UnifiedDiffRow::Context { text, .. }) if text == "line 20"
    ));
    assert!(matches!(
        expanded_s.last(),
        Some(SplitDiffRow::Pair {
            right: Some(SplitCell { text, .. }),
            ..
        }) if text == "line 20"
    ));
}

#[test]
fn builds_code_excerpt_unified_matching_balade_viewer() {
    let block = CodeBlock {
        file: "src/reader.ts".to_owned(),
        from: 10,
        to: 12,
        lang: "typescript".to_owned(),
        view: CodeView::Diff,
        collapsed: false,
        lines: vec![
            "const a = 1;".to_owned(),
            "const b = 3;".to_owned(),
            "const c = 4;".to_owned(),
        ],
        changed: vec![11],
        mark: vec![],
        expect: None,
    };
    assert_eq!(
        build_code_excerpt_unified(&block),
        "--- a/src/reader.ts\n+++ b/src/reader.ts\n@@ -10,2 +10,3 @@\n const a = 1;\n+const b = 3;\n const c = 4;"
    );

    let mut all_changed = block.clone();
    all_changed.changed = vec![10, 11, 12];
    assert!(build_code_excerpt_unified(&all_changed).contains("@@ -0,0 +10,3 @@"));

    let mut untouched = block;
    untouched.changed.clear();
    assert!(build_code_excerpt_unified(&untouched).is_empty());
}

#[test]
fn reconciles_review_marks_computes_progress_and_wraps_next_unreviewed() {
    let payload = decode_walkthrough(&sample_full_payload_json()).expect("decode");

    // Empty stored state initializes cleanly with changed = false.
    let fresh = reconcile_review_state(&payload, None);
    assert!(!fresh.changed);
    assert_eq!(fresh.state.version, 1);
    assert_eq!(fresh.state.pr, Some(42));
    assert_eq!(fresh.state.stamp, "a".repeat(40));
    assert_eq!(section_progress(&payload, &fresh.state), (0, 2));
    assert_eq!(
        section_file_paths(&payload, &payload.sections[0]),
        vec!["src/reader.ts".to_owned(), "src/new_name.rs".to_owned()]
    );
    assert_eq!(
        section_file_progress(&payload, &payload.sections[0], &fresh.state),
        (0, 2)
    );
    assert_eq!(
        next_unreviewed_section(&payload, &fresh.state, None),
        Some("sec-all")
    );

    // Stored state with one valid section, one stale section, one removed section,
    // one valid file, one stale file, and one removed file.
    let mut stored = empty_review_state(&payload);
    stored.sections.insert(
        "sec-all".to_owned(),
        ReviewMark {
            hash: "sec-hash-1".to_owned(),
            at: "2026-12-09T10:00:00Z".to_owned(),
        },
    );
    stored.sections.insert(
        "sec-two".to_owned(),
        ReviewMark {
            hash: "old-stale-hash".to_owned(),
            at: "2026-12-09T10:01:00Z".to_owned(),
        },
    );
    stored.sections.insert(
        "sec-deleted".to_owned(),
        ReviewMark {
            hash: "gone".to_owned(),
            at: "2026-12-09T10:02:00Z".to_owned(),
        },
    );
    stored.files.insert(
        file_mark_key("sec-all", "src/reader.ts"),
        ReviewMark {
            hash: "hash-reader".to_owned(),
            at: "2026-12-09T10:03:00Z".to_owned(),
        },
    );
    stored.files.insert(
        file_mark_key("sec-all", "src/new_name.rs"),
        ReviewMark {
            hash: "stale-file-hash".to_owned(),
            at: "2026-12-09T10:04:00Z".to_owned(),
        },
    );
    stored.files.insert(
        file_mark_key("sec-all", "src/gone.rs"),
        ReviewMark {
            hash: "gone".to_owned(),
            at: "2026-12-09T10:05:00Z".to_owned(),
        },
    );

    let reconciled = reconcile_review_state(&payload, Some(stored));
    assert!(reconciled.changed);
    assert_eq!(reconciled.reset_sections, vec!["Follow-up".to_owned()]);
    assert_eq!(reconciled.reset_files, vec!["src/new_name.rs".to_owned()]);
    assert!(is_section_reviewed(&reconciled.state, "sec-all"));
    assert!(!is_section_reviewed(&reconciled.state, "sec-two"));
    assert!(is_file_reviewed(
        &reconciled.state,
        "sec-all",
        "src/reader.ts"
    ));
    assert!(!is_file_reviewed(
        &reconciled.state,
        "sec-all",
        "src/new_name.rs"
    ));

    assert_eq!(section_progress(&payload, &reconciled.state), (1, 2));
    assert_eq!(
        section_file_progress(&payload, &payload.sections[0], &reconciled.state),
        (1, 2)
    );
    assert_eq!(
        next_unreviewed_section(&payload, &reconciled.state, Some("sec-all")),
        Some("sec-two")
    );
    // Wraps around when starting at the last section and first is unreviewed.
    let toggled = toggle_section_mark(
        &payload,
        &reconciled.state,
        "sec-all",
        "2026-12-09T11:00:00Z",
    );
    let toggled = toggle_section_mark(&payload, &toggled, "sec-two", "2026-12-09T11:01:00Z");
    assert_eq!(
        next_unreviewed_section(&payload, &toggled, Some("sec-two")),
        Some("sec-all")
    );
    let all_done = toggle_section_mark(&payload, &toggled, "sec-all", "2026-12-09T11:02:00Z");
    assert_eq!(next_unreviewed_section(&payload, &all_done, None), None);

    // Serialization omits `pr` when None.
    let no_pr = WalkthroughReviewState {
        version: 1,
        walkthrough: "doc.md".to_owned(),
        pr: None,
        stamp: "a".repeat(40),
        sections: BTreeMap::new(),
        files: BTreeMap::new(),
    };
    let wire = serde_json::to_string(&no_pr).expect("serialize");
    assert!(!wire.contains("\"pr\""));
}

#[test]
fn rejects_malformed_utf8_hunk_lines_and_extreme_u64_max_headers_without_panicking() {
    // Leading multi-byte UTF-8 character (`é`, `→`) in a malformed hunk body must return Err, not panic.
    let bad_utf8_patch = "@@ -1,1 +1,1 @@\néinvalid-marker\n";
    let err = apply_unified_patch("hello\n", bad_utf8_patch, false)
        .expect_err("malformed UTF-8 marker must fail cleanly");
    assert!(err.contains("unexpected hunk line marker"));

    let bad_arrow_patch = "@@ -1,1 +1,1 @@\n→invalid-marker\n";
    assert!(apply_unified_patch("hello\n", bad_arrow_patch, false).is_err());

    // Extreme u64::MAX / oversized hunk headers must return Err in apply_unified_patch and
    // safe Meta fallback rows in build_file_diff_rows without overflow or panic.
    let max_header = format!("@@ -{},1 +1,1 @@\n-a\n+b\n", u64::MAX);
    let max_err = apply_unified_patch("a\n", &max_header, false)
        .expect_err("u64::MAX hunk header must fail cleanly");
    assert!(max_err.contains("malformed hunk header"));

    let huge_count = "@@ -1,99999999 +1,1 @@\n-a\n+b\n";
    assert!(apply_unified_patch("a\n", huge_count, false).is_err());

    let (u_rows, s_rows) = build_file_diff_rows(
        &max_header,
        &FileContentResolution::LeftOut(OmissionReason::Unavailable),
        &HashMap::new(),
    );
    assert!(!u_rows.is_empty());
    assert!(u_rows.iter().all(|r| matches!(r, UnifiedDiffRow::Meta(_))));
    assert!(s_rows.iter().all(|r| matches!(r, SplitDiffRow::Meta(_))));
}

#[test]
fn clamps_diagram_node_grid_coords_and_validates_git_blob_shas() {
    let mut raw = sample_full_payload_json();
    // Set extreme col/row on the diagram block (index 12 in sample_blocks_json).
    raw["sections"][0]["blocks"][12]["nodes"][0]["col"] = json!(-50);
    raw["sections"][0]["blocks"][12]["nodes"][0]["row"] = json!(i64::MAX);
    raw["sections"][0]["blocks"][12]["nodes"][1]["col"] = json!(999_999);
    raw["sections"][0]["blocks"][12]["nodes"][1]["row"] = json!(-1);

    // Give omitted file invalid blob SHAs (short, uppercase, non-hex) vs valid 64-char SHA-256.
    raw["files"][1]["diff"]["oldBlob"] = json!("NOT-A-VALID-SHA");
    raw["files"][1]["diff"]["newBlob"] = json!("A".repeat(40)); // uppercase rejected

    let decoded = decode_walkthrough(&raw).expect("decodes with clamped coords and filtered blobs");
    let Block::Diagram { nodes, .. } = &decoded.sections[0].blocks[12] else {
        panic!("expected diagram block");
    };
    assert_eq!(nodes[0].col, 0);
    assert_eq!(nodes[0].row, 64);
    assert_eq!(nodes[1].col, 64);
    assert_eq!(nodes[1].row, 0);

    assert!(matches!(
        &decoded.files[1].diff,
        Some(WalkthroughFileDiff::Omitted {
            old_blob: None,
            new_blob: None,
            ..
        })
    ));
    // With invalid `newBlob` stripped to None, resolve_file_contents falls back to LeftOut.
    assert_eq!(
        resolve_file_contents(&decoded.files[1], None, false),
        FileContentResolution::LeftOut(OmissionReason::Referenced)
    );

    // Valid 40-char SHA-1 and 64-char SHA-256 lowercase hex pass validation.
    assert!(is_valid_git_sha(&"0123456789abcdef".repeat(4)));
    assert!(is_valid_git_sha(&"a".repeat(40)));
    assert!(!is_valid_git_sha(&"A".repeat(40)));
    assert!(!is_valid_git_sha("abc123"));
    assert!(!is_valid_git_sha(&"g".repeat(40)));
}

#[test]
fn reports_leading_between_trailing_gap_positions_strips_crlf_and_keeps_trailing_empty_context() {
    let mut old_lines = Vec::new();
    let mut new_lines = Vec::new();
    for i in 1..=25 {
        if i == 6 {
            old_lines.push("old_six".to_owned());
            new_lines.push("new_six".to_owned());
        } else if i == 18 {
            old_lines.push("old_eighteen".to_owned());
            new_lines.push("new_eighteen".to_owned());
        } else {
            old_lines.push(format!("line_{i}"));
            new_lines.push(format!("line_{i}"));
        }
    }
    // CRLF file contents must expand without leaking `\r`.
    let old_crlf = format!("{}\r\n", old_lines.join("\r\n"));
    let new_crlf = format!("{}\r\n", new_lines.join("\r\n"));
    let unified_two_hunks = "\
@@ -5,3 +5,3 @@\r\n\
 line_5\r\n\
-old_six\r\n\
+new_six\r\n\
 line_7\r\n\
@@ -17,3 +17,3 @@\r\n\
 line_17\r\n\
-old_eighteen\r\n\
+new_eighteen\r\n\
 line_19\r\n";

    let resolution = FileContentResolution::Whole {
        old: Some(old_crlf),
        new: Some(new_crlf),
    };
    let (u_rows, _s_rows) = build_file_diff_rows(unified_two_hunks, &resolution, &HashMap::new());
    let gaps: Vec<&HunkGap> = u_rows
        .iter()
        .filter_map(|r| match r {
            UnifiedDiffRow::HunkGap(gap) => Some(gap),
            _ => None,
        })
        .collect();
    assert_eq!(gaps.len(), 3);
    assert_eq!(gaps[0].position, GapPosition::Leading);
    assert_eq!(gaps[0].hidden_lines, 4); // lines 1..=4
    assert_eq!(gaps[1].position, GapPosition::Between);
    assert_eq!(gaps[1].hidden_lines, 9); // lines 8..=16
    assert_eq!(gaps[2].position, GapPosition::Trailing);
    assert_eq!(gaps[2].hidden_lines, 6); // lines 20..=25

    // Expand all three gaps and verify no expanded or hunk text contains `\r`.
    let mut expansions = HashMap::new();
    for idx in 0..3 {
        expansions.insert(
            idx,
            GapExpansion {
                top: 0,
                bottom: 0,
                all: true,
            },
        );
    }
    let (expanded_u, _) = build_file_diff_rows(unified_two_hunks, &resolution, &expansions);
    for row in &expanded_u {
        match row {
            UnifiedDiffRow::Context { text, .. }
            | UnifiedDiffRow::Added { text, .. }
            | UnifiedDiffRow::Removed { text, .. } => {
                assert!(!text.contains('\r'), "CRLF leak in diff row text: {text:?}");
            }
            _ => {}
        }
    }
    assert!(expanded_u.iter().any(|r| matches!(
        r,
        UnifiedDiffRow::Context { old_line: 1, text, .. } if text == "line_1"
    )));
    assert!(expanded_u.iter().any(|r| matches!(
        r,
        UnifiedDiffRow::Context { old_line: 25, text, .. } if text == "line_25"
    )));

    // Trailing empty context line when `unified` lacks a final newline must NOT be dropped.
    let no_trailing_nl_empty_ctx = "@@ -1,2 +1,2 @@\n-old\n+new\n";
    let (rows_ctx, _) = build_file_diff_rows(
        no_trailing_nl_empty_ctx,
        &FileContentResolution::LeftOut(OmissionReason::Unavailable),
        &HashMap::new(),
    );
    assert!(matches!(
        rows_ctx.last(),
        Some(UnifiedDiffRow::Context {
            old_line: 2,
            new_line: 2,
            text,
        }) if text.is_empty()
    ));
}
