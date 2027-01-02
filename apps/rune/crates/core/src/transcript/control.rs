//! What the operator can do with a live session. `packages/core/test/fixtures/run-message-box.json`
//! lists the states, which the web app reads too.

use crate::api::types::OperatorActionPayload;
use crate::commands::InterveneKind;
use crate::transcript::TranscriptSession;

/// What **Resume** tells the agent. Only a message ends a pause. An agent that replies to it without
/// a tool call gets one more turn, so the message asks a finished agent for its report again.
pub const RESUME_MESSAGE: &str =
    "Continue the task. If it is complete, check the checkout and return your final report again.";

impl InterveneKind {
    /// The requests that the server gets, in their order.
    pub fn requests(&self) -> Vec<OperatorActionPayload> {
        let steer = |message: &str| OperatorActionPayload::Steer {
            message: message.to_owned(),
            id: None,
        };
        let then_release = |message: Option<OperatorActionPayload>, release: bool| {
            let release = release.then_some(OperatorActionPayload::Release);
            message.into_iter().chain(release).collect()
        };
        match self {
            Self::Steer(message) => vec![steer(message)],
            Self::Message { text, release } => then_release(Some(steer(text)), *release),
            Self::Interrupt => vec![OperatorActionPayload::Interrupt],
            Self::Release => vec![OperatorActionPayload::Release],
            Self::ReturnAnswer => vec![OperatorActionPayload::ReturnAnswer],
            Self::Resume { message, release } => {
                then_release(message.then(|| steer(RESUME_MESSAGE)), *release)
            }
        }
    }
}

impl TranscriptSession {
    /// Whether the session does nothing until the operator acts: it is paused, or its turn ended
    /// under a Hold, which an `OperatorMessage` from the API places.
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
