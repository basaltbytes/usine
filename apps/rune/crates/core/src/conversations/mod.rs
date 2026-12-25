//! Pure supervisor conversation timeline builder and permission-request formatting engine.

pub mod computers;
pub mod requests;
#[cfg(test)]
mod tests;
pub mod timeline;

pub use requests::{
    ArgumentRow, RequestTone, allowance_label, argument_rows, arguments_auto_open, denied_label,
    failure_reason, is_valid_json_text, outcome_label, request_tone, waiting_for_computer_label,
};
pub use timeline::{
    ActiveToolCall, ActivityStep, ConversationTurn, PendingMessage, ReasoningStep, SupervisorReply,
    ToolBurstGroup, TurnPrompt, build_conversation_timeline, summarize_tool_call,
};

mod usage;
pub use usage::{ConversationUsage, conversation_usage};
