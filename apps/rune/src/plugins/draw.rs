//! What a script's status bar entries show, and when an entry has to be drawn again.

use rune::Icon;
use rune_psychoscript::Data;
use usine_rune_core::plugins::{contract, one_line};

use super::api::{Ages, Origin, Reading, Shared, read_call};
use super::snapshots::View;
use crate::commands::{CommandCall, ids};
use crate::slots::{InNarrowBar, Mark, StatusItem, Tone};
use crate::state::AppState;
use crate::theme::icons;

/// The longest text of an item. The bar has room for a few words of each entry.
const MAX_TEXT: usize = 60;
const MAX_WORDS: usize = 200;

/// What an entry showed last, and what that was made from.
pub(super) struct Drawn {
    /// What to show, or why the script can't say.
    pub item: Result<Option<StatusItem>, String>,
    /// See [`Decoded::press`].
    pub press: Option<Result<CommandCall, String>>,
    /// Why a press on the item does nothing, when the script can't run its command.
    pub refused: Option<String>,
    pub basis: Basis,
}

/// What a script drew an entry from.
#[derive(Clone)]
pub(super) struct Basis {
    /// See [`Engine::version`](super::engine::Engine::version).
    version: u64,
    /// The identity of the theme.
    theme: u64,
    views: Vec<(View, u64)>,
    pub ages: Ages,
}

impl Basis {
    pub fn new(version: u64, theme: u64, reading: Reading, shared: &Shared) -> Self {
        let views = reading.views.into_iter();
        Self {
            version,
            theme,
            views: views
                .map(|view| (view, shared.snapshots.revision(view)))
                .collect(),
            ages: reading.ages,
        }
    }

    /// Whether the entry can show something else now.
    pub fn is_stale(&self, version: u64, theme: u64, shared: &Shared) -> bool {
        self.version != version || self.has_other_data(theme, shared)
    }

    /// Whether what the script read is another now, and not only what the script holds itself.
    pub fn has_other_data(&self, theme: u64, shared: &Shared) -> bool {
        let moved = |(view, revision): &(View, u64)| shared.snapshots.revision(*view) != *revision;
        self.theme != theme || self.views.iter().any(moved) || shared.is_old(&self.ages)
    }

    /// Leaves only what the draw of `origin` read.
    pub fn only(mut self, origin: &Origin) -> Self {
        self.views.retain(|(view, _)| origin.views.contains(view));
        self.ages.retain(|time, _| origin.times.contains(time));
        self
    }

    /// Adds what an earlier draw read, whose nodes the script can still show.
    pub fn include(&mut self, earlier: &Self) {
        for read in &earlier.views {
            if !self.views.iter().any(|(view, _)| *view == read.0) {
                self.views.push(*read);
            }
        }
        for (time, age) in &earlier.ages {
            self.ages.entry(time.clone()).or_insert_with(|| age.clone());
        }
    }
}

impl AppState {
    /// What the entry showed when the script last drew it. This enters no script.
    pub(super) fn script_item(&self, id: &str, entry: &str) -> Option<StatusItem> {
        let script = self.desktop_plugins.get(id)?;
        let mut drawn = script.running()?.drawn.iter();
        let (_, drawn) = drawn.find(|(drawn, _)| drawn == entry)?;
        match &drawn.item {
            Ok(item) => {
                let mut item = item.clone()?;
                if drawn.refused.is_none() {
                    item.press = drawn.press.clone().and_then(Result::ok);
                }
                Some(item.in_narrow_bar(InNarrowBar::GivesWay))
            }
            Err(problem) => Some(
                StatusItem::new(script.name())
                    .mark(Mark::Dot(Tone::Bad))
                    .tone(Tone::Bad)
                    .tooltip(problem.clone())
                    .on_press(ids::DESKTOP_PLUGINS_OPEN.on(id))
                    .in_narrow_bar(InNarrowBar::GivesWay),
            ),
        }
    }
}

/// An item that a handler returned, and the fields that the contract doesn't have.
#[derive(Debug, Default)]
pub(super) struct Decoded {
    pub item: Option<StatusItem>,
    /// The command of the item, or why the app doesn't read its ID. `item` leaves it out.
    pub press: Option<Result<CommandCall, String>>,
    pub unknown: Vec<String>,
}

/// Reads what a handler returned. The error names the field that is wrong.
pub(super) fn decode(data: &Data) -> Result<Decoded, String> {
    let fields = match data {
        Data::Nil => return Ok(Decoded::default()),
        Data::Map(fields) => fields,
        _ => return Err("show must return an object or null".to_owned()),
    };
    let get = |name: &str| fields.get(name).filter(|value| **value != Data::Nil);
    let text = |name: &str, longest: usize| match get(name) {
        None => Ok(None),
        Some(Data::String(text)) => Ok(Some(one_line(text, longest))),
        Some(_) => Err(format!("{name} must be text")),
    };

    let words = text("text", MAX_TEXT)?.ok_or("text is missing")?;
    if words.is_empty() {
        return Err("text is empty".to_owned());
    }
    let tone = match text("tone", MAX_TEXT)? {
        Some(name) => tone(&name).ok_or_else(|| format!("there is no tone \"{name}\""))?,
        None => Tone::Neutral,
    };
    let mut item = StatusItem::new(words).tone(tone);
    item.detail = text("detail", MAX_TEXT)?.filter(|text| !text.is_empty());
    item.label = text("label", MAX_WORDS)?.filter(|text| !text.is_empty());
    item.tooltip = text("tooltip", MAX_WORDS)?.filter(|text| !text.is_empty());
    item.mark = if let Some(name) = text("icon", MAX_TEXT)? {
        let icon = icon(&name).ok_or_else(|| format!("there is no icon \"{name}\""))?;
        Some(Mark::Icon(icon))
    } else if get("dot").is_some_and(|dot| dot.as_bool() != Some(false)) {
        Some(Mark::Dot(tone))
    } else {
        get("meter").map(meter).transpose()?
    };
    // The whole ID, because a shorter one can be another command.
    let mut press = None;
    if let Some(command) = get("command") {
        let command = command
            .as_str()
            .ok_or("command must be the ID of a command")?;
        let target = get("target")
            .map(|target| target.as_str().ok_or("target must be text"))
            .transpose()?;
        press = Some(read_call(command, target.map(str::to_owned)));
    }

    let shape = contract::shape("StatusItem");
    let unknown = fields
        .keys()
        .filter(|name| !shape.is_some_and(|shape| shape.has(name)));
    Ok(Decoded {
        unknown: unknown.cloned().collect(),
        item: Some(item),
        press,
    })
}

fn meter(data: &Data) -> Result<Mark, String> {
    let units = |name: &str| {
        let units = data
            .get(name)
            .as_i64()
            .and_then(|units| u64::try_from(units).ok());
        units.ok_or_else(|| format!("meter.{name} must be a whole number"))
    };
    Ok(Mark::Meter {
        used: units("used")?,
        capacity: units("capacity")?,
    })
}

pub(super) fn tone(name: &str) -> Option<Tone> {
    Some(match name {
        "neutral" => Tone::Neutral,
        "good" => Tone::Good,
        "waiting" => Tone::Waiting,
        "attention" => Tone::Attention,
        "bad" => Tone::Bad,
        _ => return None,
    })
}

pub(super) fn icon(name: &str) -> Option<&'static Icon> {
    Some(match name {
        "alert" => &icons::ALERT,
        "archive" => &icons::ARCHIVE,
        "bell" => &icons::BELL,
        "board" => &icons::BOARD,
        "book" => &icons::BOOK,
        "chart" => &icons::CHART,
        "check" => &icons::CHECK,
        "circle" => &icons::CIRCLE,
        "clock" => &icons::CLOCK,
        "code" => &icons::CODE,
        "conversations" => &icons::CONVERSATIONS,
        "external" => &icons::EXTERNAL,
        "eye" => &icons::EYE,
        "folder" => &icons::FOLDER,
        "gear" => &icons::GEAR,
        "git-branch" => &icons::GIT_BRANCH,
        "git-commit" => &icons::GIT_COMMIT,
        "history" => &icons::HISTORY,
        "info" => &icons::INFO,
        "issue" => &icons::ISSUE,
        "key" => &icons::KEY,
        "layers" => &icons::LAYERS,
        "link" => &icons::LINK,
        "loops" => &icons::LOOPS,
        "overview" => &icons::OVERVIEW,
        "pause" => &icons::PAUSE,
        "play" => &icons::PLAY,
        "plug" => &icons::PLUG,
        "pull-request" => &icons::PULL_REQUEST,
        "refresh" => &icons::REFRESH,
        "robot" => &icons::ROBOT,
        "search" => &icons::SEARCH,
        "server" => &icons::SERVER,
        "shield" => &icons::SHIELD,
        "sparkles" => &icons::SPARKLES,
        "tag" => &icons::TAG,
        "tasks" => &icons::TASKS,
        "terminal" => &icons::TERMINAL,
        "user" => &icons::USER,
        "users" => &icons::USERS,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map(fields: &[(&str, Data)]) -> Data {
        let fields = fields
            .iter()
            .map(|(name, value)| ((*name).to_owned(), value.clone()));
        Data::Map(fields.collect())
    }

    /// Catches a name that `usine.d.ts` offers and the app refuses.
    #[test]
    fn every_name_of_the_contract_has_a_meaning() {
        for name in contract::ICONS {
            assert!(icon(name).is_some(), "{name}");
        }
        for name in contract::TONES {
            assert!(tone(name).is_some(), "{name}");
        }
    }

    /// Catches an item that breaks the bar, and an error that doesn't help to repair the script.
    #[test]
    fn an_item_is_checked_field_by_field() {
        let long = "word ".repeat(40);
        let full = map(&[
            ("text", Data::from(format!("two\nlines {long}"))),
            ("dot", Data::Bool(true)),
            ("tone", Data::from("bad")),
            ("command", Data::from("task.open:core#12")),
            ("colour", Data::from("red")),
        ]);
        let decoded = decode(&full).expect("an item");
        let item = decoded.item.expect("an item");
        assert!(item.text.starts_with("two lines word") && item.text.ends_with('…'));
        assert!(matches!(item.mark, Some(Mark::Dot(Tone::Bad))));
        assert_eq!(decoded.press, Some(Ok(ids::TASK_OPEN.on("core#12"))));
        assert_eq!(decoded.unknown, ["colour"]);

        assert!(decode(&Data::Nil).expect("nothing").item.is_none());
        let text = ("text", Data::from("a"));
        for (data, expected) in [
            (Data::from("a"), "show must return an object or null"),
            (map(&[]), "text is missing"),
            (map(&[("text", Data::from(" "))]), "text is empty"),
            (map(&[("text", Data::from(1.0))]), "text must be text"),
            (
                map(&[text.clone(), ("icon", Data::from("bug"))]),
                "there is no icon \"bug\"",
            ),
            (
                map(&[text.clone(), ("meter", map(&[]))]),
                "meter.used must be a whole number",
            ),
        ] {
            assert_eq!(decode(&data).expect_err(expected), expected);
        }
    }
}
