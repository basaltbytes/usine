//! Pure-Rust `@balade/viewer` (v0.22.0) walkthrough engine: AST decoder, diff & patch
//! reconstruction, and review-mark reconciliation.

pub mod patch;
pub mod review;
pub mod types;

#[cfg(test)]
mod tests;

pub use patch::{
    FileContentResolution, GapExpansion, GapPosition, HunkGap, OmissionReason, SplitCell,
    SplitCellKind, SplitDiffRow, UnifiedDiffRow, apply_unified_patch, build_code_excerpt_unified,
    build_file_diff_rows, resolve_file_contents, sha256_hex,
};
pub use review::{
    ReconciledReview, ReviewMark, WalkthroughReviewState, empty_review_state, file_mark_key,
    is_file_reviewed, is_section_reviewed, next_unreviewed_section, reconcile_review_state,
    section_file_paths, section_file_progress, section_progress, toggle_file_mark,
    toggle_section_mark,
};
pub use types::{
    BadgeTone, Block, CalloutTone, CardItem, CodeBlock, CodeExpect, CodeView, ContentOmission,
    DiagramChange, DiagramCompartment, DiagramEdge, DiagramEdgeKind, DiagramNode, FieldRow,
    FileGroup, FileStatus, I18nEntries, I18nRow, Inline, MatrixRow, MdNode, NavNode, PatternItem,
    SectionBadge, TestCaseItem, TestKind, WalkthroughDecodeError, WalkthroughErrorCard,
    WalkthroughFile, WalkthroughFileDiff, WalkthroughLang, WalkthroughPayload, WalkthroughPr,
    WalkthroughSection, WalkthroughStats, decode_walkthrough, diff_size_from_raw,
    inline_node_plain_text, inline_plain_text, is_safe_http_url, is_valid_git_sha,
    live_head_distance, unwrap_walkthrough_payload,
};
