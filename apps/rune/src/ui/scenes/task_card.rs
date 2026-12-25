//! The task cards that the board scenes share.

use usine_rune_core::api::types::{
    BoardItemLink, BoardTaskView, CostView, LoopStateEntry, PullRequestRef, RunStateView,
    RunSummaryView, TaskPoolUsageView, UsageSummary,
};

use super::sample_run_summary;

pub(super) struct TaskCardSeed<'a> {
    pub(super) num: u64,
    pub(super) title: &'a str,
    pub(super) labels: &'a [&'a str],
    pub(super) pr_num: Option<u64>,
    pub(super) run_state: Option<&'a str>,
    pub(super) loop_states: &'a [(&'a str, &'a str)],
    pub(super) needs_you: bool,
    pub(super) duration_ms: u64,
    pub(super) tokens: u64,
    pub(super) cost_usd: f64,
}

pub(super) fn build_task_card(seed: TaskCardSeed<'_>) -> BoardTaskView {
    let labels: Vec<String> = seed.labels.iter().map(|s| (*s).to_owned()).collect();
    let loop_states: Vec<LoopStateEntry> = seed
        .loop_states
        .iter()
        .map(|(name, st)| LoopStateEntry {
            loop_name: (*name).to_owned(),
            state: RunStateView::from(*st),
        })
        .collect();
    let run_count = if seed.run_state.is_some() {
        (loop_states.len() as u64).max(2)
    } else {
        0
    };
    BoardTaskView {
        item_key: format!("acme/core#{}", seed.num),
        kind: "issue".to_owned(),
        number: seed.num,
        title: seed.title.to_owned(),
        url: format!("https://github.com/acme/core/issues/{}", seed.num),
        state: "issue-open".to_owned(),
        repository: "acme/core".to_owned(),
        labels: labels.clone(),
        items: vec![BoardItemLink {
            item_key: format!("acme/core#{}", seed.num),
            kind: "issue".to_owned(),
            number: seed.num,
            title: seed.title.to_owned(),
            url: format!("https://github.com/acme/core/issues/{}", seed.num),
            state: "issue-open".to_owned(),
            labels,
            conflicting: false,
        }],
        pull_request: seed.pr_num.map(|n| PullRequestRef {
            number: n,
            url: format!("https://github.com/acme/core/pull/{n}"),
            state: "pr-open".to_owned(),
        }),
        run_count,
        attempt_count: run_count,
        run_context: Vec::new(),
        loop_states,
        run: seed.run_state.map(|st| RunSummaryView {
            item_key: format!("acme/core#{}", seed.num),
            ..sample_run_summary(&format!("run-{}", seed.num), "core/implement", st)
        }),
        needs_you: seed.needs_you,
        conflicting: false,
        loops: vec!["core/implement".to_owned()],
        usage: UsageSummary {
            duration_millis: seed.duration_ms,
            running_since: Vec::new(),
            unmeasured: 0,
            tokens: seed.tokens,
            pools: if seed.tokens > 0 {
                vec![TaskPoolUsageView {
                    pool: "default".to_owned(),
                    label: "Primary pool".to_owned(),
                    tokens: seed.tokens,
                    cost: (seed.cost_usd > 0.0).then_some(CostView {
                        usd: seed.cost_usd,
                        estimate: false,
                    }),
                    unpriced: false,
                }]
            } else {
                Vec::new()
            },
            cost: (seed.cost_usd > 0.0).then_some(CostView {
                usd: seed.cost_usd,
                estimate: false,
            }),
        },
        can: None,
    }
}
