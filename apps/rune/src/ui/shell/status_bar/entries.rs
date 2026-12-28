//! The status bar's own entries: facts about the whole instance.

use usine_rune_core::commands::ServerPhase;

use crate::commands::ids;
use crate::slots::{Entry, InNarrowBar, Mark, StatusItem, Tone};
use crate::state::{AppState, Route, format_cost, format_tokens};
use crate::theme::icons;
use crate::ui::shell::instance_name;

pub(crate) fn entries() -> Vec<Entry<StatusItem>> {
    vec![
        Entry::new("connection", connection).at(10),
        Entry::new("running", running)
            .at(20)
            .visible(|s| can_open(s, &Route::Overview)),
        Entry::new("needs-you", needs_you)
            .at(30)
            .visible(|s| can_open(s, &Route::Overview) && s.needs_you_total() > 0),
        Entry::new("slots", worker_slots)
            .at(40)
            .visible(|s| !s.in_setup() && can_open(s, &Route::Workers) && slot_use(s).1 > 0),
        Entry::new("usage", usage).at(50).visible(|s| {
            can_open(s, &Route::Overview) && !s.desk.running.is_empty() && s.desk.usage.tokens > 0
        }),
        Entry::optional("plugins", plugin_errors).at(70),
    ]
}

/// Whether `route` opens for this user, by the two checks the shell makes before it shows a page.
pub(crate) fn can_open(state: &AppState, route: &Route) -> bool {
    state.can_access_route(route)
        && route
            .operator_view()
            .is_none_or(|view| state.shows_view(view))
}

/// The state of the connection in words, and whether it is good.
pub(crate) fn connection_status(state: &AppState) -> (&'static str, Tone) {
    match state.server.phase {
        ServerPhase::Ready if state.sse_live => ("Live", Tone::Good),
        ServerPhase::Ready => ("Idle", Tone::Waiting),
        ServerPhase::Error => (ServerPhase::Error.label(), Tone::Bad),
        phase => (phase.label(), Tone::Waiting),
    }
}

fn connection(state: &AppState) -> StatusItem {
    let (status, tone) = connection_status(state);
    let instance = instance_name(state);
    StatusItem::new(status)
        .label(format!("{status}, {instance}. Open connections"))
        .mark(Mark::Dot(tone))
        .detail(instance)
        .opens_chooser()
        .on_press(ids::CONNECTIONS_OPEN)
}

fn running(state: &AppState) -> StatusItem {
    StatusItem::new(format!("{} running", state.running_total()))
        .mark(Mark::Icon(&icons::PLAY))
        .on_press(ids::NAV_OVERVIEW)
}

fn needs_you(state: &AppState) -> StatusItem {
    let needs = state.needs_you_total();
    let verb = if needs == 1 { "needs" } else { "need" };
    StatusItem::new(format!("{needs} {verb} you"))
        .mark(Mark::Dot(Tone::Attention))
        .tone(Tone::Attention)
        .on_press(ids::NAV_OVERVIEW)
}

/// The worker slots in use, and all of them.
fn slot_use(state: &AppState) -> (u64, u64) {
    let slots = || state.desk.workers.iter().map(|worker| &worker.slots);
    (
        slots().map(|s| s.leased).sum(),
        slots().map(|s| s.capacity).sum(),
    )
}

fn worker_slots(state: &AppState) -> StatusItem {
    let (used, capacity) = slot_use(state);
    StatusItem::new(format!("{used}/{capacity} slots"))
        .label(format!("{used} of {capacity} worker slots in use"))
        .mark(Mark::Meter { used, capacity })
        .on_press(ids::NAV_WORKERS)
}

/// The cost and tokens so far of the runs with a running attempt.
fn usage(state: &AppState) -> StatusItem {
    let usage = &state.desk.usage;
    let tokens = format!("{} tokens", format_tokens(usage.tokens));
    let runs = match usage.measured {
        1 => "1 running run".to_owned(),
        measured => format!("{measured} running runs"),
    };
    let item = match &usage.cost {
        Some(cost) => {
            let total = format_cost(cost.usd, cost.estimate);
            let total = if cost.priced < usage.measured {
                format!("at least {total}")
            } else {
                total
            };
            StatusItem::new(total.clone())
                .detail(tokens.clone())
                .label(format!("{total}, {tokens}, {runs}"))
                .tooltip(format!("Cost so far of {runs}"))
        }
        None => StatusItem::new(tokens.clone())
            .label(format!("{tokens}, {runs}"))
            .tooltip(format!("Tokens so far of {runs}")),
    };
    item.on_press(ids::NAV_OVERVIEW)
}

/// The desktop plugins that need the user.
fn plugin_errors(state: &AppState) -> Option<StatusItem> {
    let text = match state.desktop_plugins.problems() {
        0 => return None,
        1 => "1 plugin error".to_owned(),
        count => format!("{count} plugin errors"),
    };
    Some(
        StatusItem::new(text)
            .mark(Mark::Dot(Tone::Bad))
            .tone(Tone::Bad)
            .in_narrow_bar(InNarrowBar::Stays)
            .on_press(ids::DESKTOP_PLUGINS_OPEN),
    )
}
