use serde::{Deserialize, Serialize};

/// Whether a run needed an approval, and what decided it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecision {
    pub required: bool,
    #[serde(default)]
    pub basis: ApprovalBasis,
    /// The condition as written. A loop that always or never asks has none.
    #[serde(default)]
    pub condition: Option<String>,
    /// Why the condition couldn't be evaluated.
    #[serde(default)]
    pub error: Option<String>,
    /// The label whose history the condition reads.
    #[serde(default)]
    pub ask_label: Option<String>,
    #[serde(default)]
    pub labels: Vec<ApprovalLabel>,
}

/// What decided an [`ApprovalDecision`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ApprovalBasis {
    Loop,
    Condition,
    /// The loop reads GitHub as a person, so usine can't tell who set a label.
    Identity,
    ConditionError,
    #[default]
    #[serde(other)]
    Unknown,
}

/// A label of the item, and who set it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalLabel {
    pub label: String,
    #[serde(default)]
    pub actor: Option<String>,
    #[serde(default)]
    pub actor_type: Option<String>,
}

/// What asks for an approval, in the few words that the app shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApprovalReason<'a> {
    Label {
        label: &'a str,
        actor: Option<&'a str>,
    },
    Words(&'static str),
}

impl std::fmt::Display for ApprovalReason<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Label {
                label,
                actor: Some(actor),
            } => write!(f, "{label} added by {actor}"),
            Self::Label { label, actor: None } => {
                write!(f, "{label} added by an unknown account")
            }
            Self::Words(words) => f.write_str(words),
        }
    }
}

impl ApprovalDecision {
    /// Returns what asks for the approval, or `None` when the run needed none.
    pub fn reason(&self) -> Option<ApprovalReason<'_>> {
        if !self.required {
            return None;
        }
        Some(match self.basis {
            ApprovalBasis::Loop => ApprovalReason::Words("Always asks"),
            ApprovalBasis::Identity => ApprovalReason::Words("Personal GitHub identity"),
            ApprovalBasis::ConditionError => ApprovalReason::Words("Condition can't be evaluated"),
            ApprovalBasis::Condition | ApprovalBasis::Unknown => match self.ask_label.as_deref() {
                Some(label) => {
                    let set = self.labels.iter().find(|entry| entry.label == label);
                    ApprovalReason::Label {
                        label,
                        actor: set.and_then(|entry| entry.actor.as_deref()),
                    }
                }
                None => ApprovalReason::Words("Condition met"),
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::ApprovalDecision;
    use serde_json::json;

    fn reason(decision: serde_json::Value) -> Option<String> {
        let decision: ApprovalDecision = serde_json::from_value(decision).expect("decision");
        decision.reason().map(|reason| reason.to_string())
    }

    /// Catches a wire name that the server doesn't send, a basis of a newer server that fails the
    /// whole run, and a reason on a run that needed no approval.
    #[test]
    fn a_decision_from_the_server_gives_its_short_reason() {
        let on_label = |required: bool, actor: serde_json::Value| {
            json!({
                "required": required,
                "basis": "condition",
                "condition": "labelEvents[\"ready-for-agent\"].actorType != \"User\"",
                "error": null,
                "askLabel": "ready-for-agent",
                "labels": [
                    { "label": "bug", "actor": "alice", "actorType": "User" },
                    { "label": "ready-for-agent", "actor": actor, "actorType": "Bot" }
                ]
            })
        };
        let labelled = "ready-for-agent added by supervisor";
        assert_eq!(
            reason(on_label(true, json!("supervisor"))).as_deref(),
            Some(labelled)
        );
        assert_eq!(
            reason(on_label(true, json!(null))).as_deref(),
            Some("ready-for-agent added by an unknown account")
        );
        assert_eq!(reason(on_label(false, json!("supervisor"))), None);
        for (basis, words) in [
            ("loop", "Always asks"),
            ("identity", "Personal GitHub identity"),
            ("condition-error", "Condition can't be evaluated"),
            ("condition", "Condition met"),
            ("of-a-newer-server", "Condition met"),
        ] {
            let decision = json!({ "required": true, "basis": basis, "labels": [] });
            assert_eq!(reason(decision).as_deref(), Some(words), "{basis}");
        }
    }
}
