//! Client-side inline reference parser and essential-mode resolver porting
//! `apps/web/src/lib/references/`.

pub mod resolve;
pub mod syntax;
#[cfg(test)]
mod tests;

pub use resolve::{
    ReferenceCatalog, ReferenceScope, ResolvedExternalIssueRef, ResolvedLabelRef, ResolvedLoopRef,
    ResolvedReference, ResolvedRunRef, ResolvedSourceRef, ResolvedTaskRef, resolve_reference,
};
pub use syntax::{
    RawReference, ReferencePlace, TextReferenceMatch, has_reference_candidate,
    parse_code_reference, scan_text_references, scan_text_references_with_bounds,
};
