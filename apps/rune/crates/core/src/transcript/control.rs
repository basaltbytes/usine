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
    /// The request that the server gets. A message ends the Hold itself: a separate Release can come
    /// after the answer to the message, which then ends the run.
    pub fn request(&self) -> OperatorActionPayload {
        let steer = |message: &str, release: bool| OperatorActionPayload::Steer {
            message: message.to_owned(),
            id: None,
            release,
        };
        match self {
            Self::Steer(message) => steer(message, false),
            Self::Message { text, release } => steer(text, *release),
            Self::Interrupt => OperatorActionPayload::Interrupt,
            Self::Release => OperatorActionPayload::Release,
            Self::ReturnAnswer => OperatorActionPayload::ReturnAnswer,
            Self::Resume { release } => steer(RESUME_MESSAGE, *release),
        }
    }
}

impl TranscriptSession {
    /// Whether the session does nothing until the operator acts: it is paused, or its turn ended
    /// and it returned no report.
    pub fn waits(&self) -> bool {
        self.paused || self.idle
    }

    /// What lets a session that [waits](Self::waits) go on.
    ///
    /// A Release ends the session with its last answer, so it goes alone only when that answer is
    /// the report. A reply to the operator isn't one, so the session gets a message. Only a message
    /// ends a pause.
    pub fn resume(&self) -> InterveneKind {
        if self.paused || self.answered_operator {
            InterveneKind::Resume { release: self.held }
        } else {
            InterveneKind::Release
        }
    }
}
