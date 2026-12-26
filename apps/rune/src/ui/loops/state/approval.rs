//! When the runs of a loop need an approval.

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ApprovalMode {
    #[default]
    None,
    Required,
    Condition,
}

impl ApprovalMode {
    /// Returns the mode of a loop's `approval` value, which is a CEL condition in the last case.
    pub fn of(approval: &str) -> Self {
        match approval {
            "none" => Self::None,
            "required" => Self::Required,
            _ => Self::Condition,
        }
    }
}
