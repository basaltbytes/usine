//! The nodes that show a time which goes on. The app counts, without a call into the script.

use std::rc::Rc;

use chrono::{DateTime, FixedOffset, SecondsFormat};
use rune::{El, Waker};
use rune_psychoscript::{NodeArgs, Prop};

use super::text;
use crate::plugins::snapshots::Snapshots;
use crate::state::duration_label_web;
use crate::theme::UsineTheme;
use crate::ui::live_clock::{LiveClockKind, LiveClockStore};

/// The clocks of one script.
pub(in crate::plugins) struct Clocks {
    pub store: Rc<LiveClockStore>,
    pub snapshots: Rc<Snapshots>,
    /// See [`Kit::run`](crate::plugins::engine::Kit::run).
    pub run: u64,
    pub waker: Option<Waker>,
}

/// What begins the keys of all clocks in the card `number` of the script that runs as `run`.
pub(in crate::plugins) fn card_clocks(run: u64, number: u64) -> String {
    format!("{run}/{number}/")
}

impl Clocks {
    /// A clock of `kind` that counts from `since`. `place` is the number of the card and the key of
    /// the node, as `ui.js` joins them.
    fn el(&self, kind: LiveClockKind, place: &str, since: &str, theme: &UsineTheme) -> El {
        // Nodes in different containers can have the same key. With the time in it, those that share
        // a clock show the same.
        let key = format!("{}/{place}/{kind:?}/{since}", self.run);
        let now = self.snapshots.now().timestamp_millis();
        let clock = self.store.bind(key, since, kind, Some(now));
        // The host sets the timer of the clocks before the view draws this one.
        if let Some(waker) = &self.waker {
            waker();
        }
        clock.fitted_el().font(theme.body_sm())
    }
}

/// Reads a time as ISO 8601 text, with the time that it stands for.
fn time(args: &NodeArgs, name: &str) -> Result<(String, DateTime<FixedOffset>), String> {
    let written = match args.get(name) {
        Some(Prop::String(text)) => Some(text.clone()),
        Some(Prop::Number(at)) if at.is_finite() => DateTime::from_timestamp_millis(*at as i64)
            .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true)),
        _ => None,
    };
    written
        .and_then(|text| {
            let time = DateTime::parse_from_rfc3339(&text).ok()?;
            Some((text, time))
        })
        .ok_or_else(|| format!("{name} must be a number of milliseconds or an ISO 8601 time"))
}

/// The card and the key that `ui.js` adds.
fn place(args: &NodeArgs) -> Result<String, String> {
    Ok(text(args, "place")?.unwrap_or_default())
}

pub(super) fn elapsed(args: &NodeArgs, clocks: &Clocks, theme: &UsineTheme) -> Result<El, String> {
    let place = place(args)?;
    let (written, since) = time(args, "since")?;
    if args.get("until").is_none() {
        return Ok(clocks.el(LiveClockKind::RunDuration, &place, &written, theme));
    }
    let (_, until) = time(args, "until")?;
    let length = until.signed_duration_since(since).num_milliseconds();
    let length = duration_label_web(u64::try_from(length).unwrap_or(0));
    Ok(rune::text(length).font(theme.body_sm()))
}

pub(super) fn relative_time(
    args: &NodeArgs,
    clocks: &Clocks,
    theme: &UsineTheme,
) -> Result<El, String> {
    let place = place(args)?;
    let (written, _) = time(args, "at")?;
    Ok(clocks.el(LiveClockKind::OverviewAgo, &place, &written, theme))
}
