//! What the operator can do with a live session. `packages/core/test/fixtures/run-message-box.json`
//! lists the states, which the web app reads too.

use crate::api::types::OperatorActionPayload;
use crate::commands::InterveneKind;
use crate::transcript::TranscriptSession;

/// What **Resume** tells the agent. Only a message ends a pause. An agent that replies to it without
/// a tool call gives an answer to the operator, with which an attempt without other results fails,
/// so the message asks a finished agent for one.
pub const RESUME_MESSAGE: &str =
    "Continue the task. If it is complete, check the checkout and return your final report again.";

impl InterveneKind {
    /// The requests that the server gets, in their order.
    pub fn requests(&self) -> Vec<OperatorActionPayload> {
        let steer = |message: &str| OperatorActionPayload::Steer {
            message: message.to_owned(),
            id: None,
        };
        vec![match self {
            Self::Steer(message) => steer(message),
            Self::OperatorMessage(message) => OperatorActionPayload::OperatorMessage {
                message: message.clone(),
                id: None,
            },
            Self::Interrupt => OperatorActionPayload::Interrupt,
            Self::Release => OperatorActionPayload::Release,
            Self::ReturnAnswer => OperatorActionPayload::ReturnAnswer,
            Self::Resume { message, release } => {
                let message = message.then(|| steer(RESUME_MESSAGE));
                let release = release.then_some(OperatorActionPayload::Release);
                return message.into_iter().chain(release).collect();
            }
        }]
    }
}

impl TranscriptSession {
    /// Whether the session does nothing until the operator acts: it is paused, or its turn ended
    /// under a Hold, which a message places.
    pub fn waits(&self) -> bool {
        self.paused || (self.held && self.idle)
    }

    /// The requests that let a session that [waits](Self::waits) go on.
    ///
    /// A Release ends the session with its last answer, so it goes alone only when that answer is
    /// the report. A reply to the operator isn't one: the session gets a message first, and the
    /// Release then ends the Hold of the turn that the message starts.
    pub fn resume(&self) -> InterveneKind {
        InterveneKind::Resume {
            message: self.paused || self.answered_operator,
            release: self.held,
        }
    }
}
