use serde_json::{Value, json};
use usine_rune_core::api::types::{
    AgentBrain, AttemptSummaryView, CurrentCallView, NeedView, RunningAttemptView,
};

use super::{
    BLOSSOM, REPOSITORY, SPARK, ago, blossom, brain, factory, header, issue, link, set_needs, spark,
};
use crate::state::{AppState, CardKind, Route};
use crate::ui::scenes::sample_run_summary;

pub(super) const RUN_AGAIN: &str =
    "Desktop app: Run again replaces another run that is still in progress";
const RIGHT_CLICK: &str = "Desktop app: a right-click menu on rows, cards, and tabs";
const RESTART: &str = "macOS: Restart to update installs the new desktop app and doesn't start it";
const PREFLIGHT: &str = "Start the server when workers fail their preflight check";
const YAML: &str = "Keep a loop's unsaved YAML when the revision changes";

struct Work {
    repository: &'static str,
    loop_name: &'static str,
    /// A scheduled run has none.
    issue: Option<(u64, &'static str)>,
    brain: AgentBrain,
    minutes: i64,
    call: Option<(&'static str, Value)>,
}

fn running(work: Work) -> RunningAttemptView {
    let id = work.issue.map_or_else(
        || work.loop_name.replace('/', "-"),
        |(number, _)| number.to_string(),
    );
    let mut run = sample_run_summary(&format!("run-{id}"), work.loop_name, "Running");
    run.repository = work.repository.to_owned();
    run.item_key = match work.issue {
        Some((number, _)) => format!("{}#{number}", work.repository),
        None => format!("schedule:{}", work.loop_name),
    };
    run.pull_request_url = None;
    RunningAttemptView {
        attempt: AttemptSummaryView {
            id: format!("att-{id}"),
            brain: work.brain,
            started_at: ago(work.minutes),
            worker: "boat-pool".to_owned(),
            ..run.attempts[0].clone()
        },
        run,
        item: work
            .issue
            .and_then(|(number, title)| link(issue(work.repository, number, title))),
        source: None,
        last_activity_at: None,
        current_call: work.call.map(|(tool, input)| CurrentCallView {
            tool: tool.to_owned(),
            input,
        }),
        warnings: Vec::new(),
    }
}

fn of_usine(
    loop_name: &'static str,
    number: u64,
    title: &'static str,
    minutes: i64,
    call: (&'static str, Value),
) -> Work {
    Work {
        repository: REPOSITORY,
        loop_name,
        issue: Some((number, title)),
        brain: spark(),
        minutes,
        call: Some(call),
    }
}

fn review() -> RunningAttemptView {
    let path = json!({ "path": "apps/rune/src/state/run/actions.rs" });
    running(Work {
        brain: blossom(),
        ..of_usine("usine/review-pr", 2016, RUN_AGAIN, 4, ("read", path))
    })
}

fn restart() -> RunningAttemptView {
    let command = json!({ "command": "cargo test -p usine-rune updates::" });
    running(of_usine(
        "usine/start-dev",
        2041,
        RESTART,
        22,
        ("bash", command),
    ))
}

pub(super) fn nightly() -> RunningAttemptView {
    running(Work {
        repository: REPOSITORY,
        loop_name: "usine/nightly-audit",
        issue: None,
        brain: brain(SPARK, "claude-sonnet-5-6", "medium"),
        minutes: 6,
        call: Some(("bash", json!({ "command": "pnpm audit --prod" }))),
    })
}

fn mini_factory() -> RunningAttemptView {
    running(Work {
        repository: "octo/mini-factory",
        loop_name: "mini-factory/build",
        issue: Some((12, "Add a retry button to the list of failed imports")),
        // Its harness has no mark here, so the row has the icon of the issue.
        brain: brain("another-harness", "kimi-k3", "high"),
        minutes: 9,
        call: None,
    })
}

fn need(tag: &str, loop_name: &str, number: u64, title: &str, more: Value) -> NeedView {
    let mut need = json!({
        "_tag": tag,
        "id": format!("need-{number}"),
        "runId": format!("run-{number}"),
        "repository": REPOSITORY,
        "loop": loop_name,
        "item": issue(REPOSITORY, number, title),
        "brain": spark(),
        "worker": null,
        "startedAt": null
    });
    if let (Some(need), Some(more)) = (need.as_object_mut(), more.as_object()) {
        need.extend(more.clone());
    }
    NeedView::from_raw(need)
}

pub(super) fn approval_of(number: u64, title: &str) -> NeedView {
    let decision = json!({ "approvalDecision": header::decision() });
    need("ApprovalNeed", "usine/start-dev", number, title, decision)
}

fn waits_for_approval() -> NeedView {
    approval_of(2017, RIGHT_CLICK)
}

pub(super) fn failure_of(number: u64, title: &str) -> NeedView {
    let more = json!({
        "failure": { "_tag": "InfraFailure", "message": "The machine stopped" },
        "outOfMemory": { "kills": 1, "memoryMib": 8192, "processes": [] },
        "brain": brain(SPARK, "claude-sonnet-5-6", "medium"),
        "worker": "boat-pool",
        "startedAt": ago(32)
    });
    need(
        "RunFailureNeed",
        "usine/start-dev-fast",
        number,
        title,
        more,
    )
}

fn out_of_memory() -> NeedView {
    failure_of(2005, PREFLIGHT)
}

fn budget_used() -> NeedView {
    let mut used = need("CycleBudgetNeed", "usine/finish-pr", 1998, YAML, json!({}));
    used.raw["runId"] = Value::Null;
    used.raw["itemLabel"] = json!(format!("{REPOSITORY}#1998"));
    used.raw["ask"] = json!({
        "id": "ask-1998", "itemKey": format!("{REPOSITORY}#1998"), "repository": REPOSITORY,
        "loop": "usine/finish-pr", "limit": 10,
        "counts": [{ "loop": "usine/finish-pr", "admitted": 10, "completed": 10 }],
        "blocks": []
    });
    used
}

fn website_failure() -> NeedView {
    let mut failure = need(
        "RunFailureNeed",
        "website/start-dev",
        87,
        "Pricing page: the yearly price doesn't change with the currency",
        json!({ "failure": { "_tag": "AgentFailure", "message": "The agent stopped" } }),
    );
    failure.raw["repository"] = json!("acme/website");
    failure.raw["brain"] = json!(brain(BLOSSOM, "gpt-5.6-sol", "high"));
    failure
}

fn on_overview(state: &mut AppState, needs: Vec<NeedView>, running: Vec<RunningAttemptView>) {
    factory(state);
    state.route = Route::Overview;
    state.desk.running = running;
    set_needs(state, needs);
}

/// Four runs of one project.
pub(in crate::ui::scenes) fn runs(state: &mut AppState) {
    let edit = json!({ "path": "ui/components/menu.rs" });
    let start = json!({ "pattern": "preflight" });
    let running = vec![
        review(),
        running(of_usine(
            "usine/start-dev",
            2017,
            RIGHT_CLICK,
            17,
            ("edit", edit),
        )),
        restart(),
        running(of_usine(
            "usine/start-dev",
            2005,
            PREFLIGHT,
            32,
            ("grep", start),
        )),
    ];
    on_overview(state, Vec::new(), running);
}

/// What waits for the operator, before two runs.
pub(in crate::ui::scenes) fn attention(state: &mut AppState) {
    let needs = vec![waits_for_approval(), out_of_memory(), budget_used()];
    on_overview(state, needs, vec![review(), restart()]);
}

pub(in crate::ui::scenes) fn projects(state: &mut AppState) {
    let needs = vec![waits_for_approval(), website_failure()];
    let running = vec![review(), restart(), nightly(), mini_factory()];
    on_overview(state, needs, running);
}

fn show_card(state: &mut AppState, row: &str) {
    state.hover_cards.show(CardKind::RunningRow, row);
    rune::scene_hover(row);
}

/// The card of a run in progress.
pub(in crate::ui::scenes) fn hover(state: &mut AppState) {
    runs(state);
    show_card(state, "nav-run-run-2016");
}

pub(in crate::ui::scenes) fn approval(state: &mut AppState) {
    attention(state);
    show_card(state, "nav-run-run-2017");
}

pub(in crate::ui::scenes) fn failed(state: &mut AppState) {
    attention(state);
    show_card(state, "nav-run-run-2005");
}

pub(in crate::ui::scenes) fn budget(state: &mut AppState) {
    attention(state);
    show_card(state, "nav-task-acme_usine-1998");
}

/// A run whose agent was deleted, and a scheduled run.
pub(in crate::ui::scenes) fn no_harness(state: &mut AppState) {
    let mut deleted = waits_for_approval();
    deleted.raw["brain"] = Value::Null;
    on_overview(state, vec![deleted], vec![nightly()]);
    show_card(state, "nav-run-run-usine-nightly-audit");
}
