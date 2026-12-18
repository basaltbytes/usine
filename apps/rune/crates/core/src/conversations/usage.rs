use crate::api::types::{TurnUsage, TurnView};

pub struct ConversationUsage {
    pub total: TurnUsage,
    pub last_tokens: Option<u64>,
    pub last_cost: Option<f64>,
}

/// Reports are cumulative. A canceled queued turn can have no report at all.
pub fn conversation_usage(turns: &[TurnView]) -> Option<ConversationUsage> {
    let mut ordered: Vec<_> = turns.iter().collect();
    ordered.sort_unstable_by_key(|turn| std::cmp::Reverse(turn.message));
    let mut reports = ordered
        .into_iter()
        .filter_map(|turn| turn.parsed_state().usage());
    let total = reports.next()?;
    let previous = reports.next();
    let last_tokens = total
        .total_tokens
        .checked_sub(previous.as_ref().map_or(0, |p| p.total_tokens));
    let previous_cost = previous.map_or(Some(0.0), |p| p.cost_usd);
    let last_cost = total
        .cost_usd
        .zip(previous_cost)
        .filter(|(now, before)| now >= before)
        .map(|(now, before)| now - before);
    Some(ConversationUsage {
        total,
        last_tokens,
        last_cost,
    })
}
