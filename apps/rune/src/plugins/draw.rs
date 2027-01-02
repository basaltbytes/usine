//! What a script's status bar entries show, and when an entry has to be drawn again.

use std::collections::{BTreeMap, BTreeSet};

use rune::Icon;
use rune_psychoscript::Data;
use usine_rune_core::plugins::{contract, one_line};

use super::api::{Ages, Origin, Reading, Shared, read_call};
use super::engine::Running;
use super::snapshots::View;
use crate::commands::{CommandCall, ids};
use crate::slots::{InNarrowBar, Mark, StatusItem, Tone};
use crate::state::AppState;
use crate::theme::icons;

/// The longest text of an item. The bar has room for a few words of each entry.
pub(super) const MAX_TEXT: usize = 60;
pub(super) const MAX_WORDS: usize = 200;
pub(super) const NOT_AN_ITEM: &str = "show must return an object or null";

/// What the entries of a slot show, when a script returns it as plain data and the app draws it.
pub(super) trait Shows: Sized {
    /// The slot, as the contract calls it.
    const SLOT: &'static str;

    /// Reads what a handler returned. The error names the field that is wrong.
    fn decode(data: &Data) -> Result<Decoded<Self>, String>;

    /// What the entries of the slot showed last, by the script's own IDs.
    fn drawn(running: &mut Running) -> &mut Vec<(String, Drawn<Self>)>;

    fn presses(&mut self) -> impl Iterator<Item = &mut Press>;
}

/// What an entry showed last, and what that was made from.
pub(super) struct Drawn<T> {
    /// What to show, or why the script can't say.
    pub item: Result<Option<T>, String>,
    /// Why presses on it do nothing, as far as the log says it.
    pub refusals: BTreeSet<String>,
    pub basis: Basis,
}

/// An item that a handler returned, and what the log says about it.
#[derive(Debug)]
pub(super) struct Decoded<T> {
    /// `None` shows nothing.
    pub item: Option<T>,
    /// The fields that the contract doesn't have.
    pub unknown: Vec<String>,
    /// What the script can do better, although the item shows.
    pub warnings: Vec<String>,
}

/// What a press on an item runs.
#[derive(Debug)]
pub(super) struct Press {
    /// The error says why the app doesn't read the ID.
    pub call: Result<CommandCall, String>,
    /// Why a press does nothing, when the script can't run the command.
    pub refused: Option<String>,
}

impl Press {
    /// Reads the fields `command` and `target`. The app reads the whole ID, because a shorter one can
    /// be another command.
    pub fn read(fields: &Fields<'_>) -> Result<Option<Self>, String> {
        let Some(command) = fields.get("command") else {
            return Ok(None);
        };
        let command = command
            .as_str()
            .ok_or("command must be the ID of a command")?;
        let target = fields
            .get("target")
            .map(|target| target.as_str().ok_or("target must be text"))
            .transpose()?;
        Ok(Some(Self {
            call: read_call(command, target.map(str::to_owned)),
            refused: None,
        }))
    }

    /// The command, unless the script can't run it.
    pub fn allowed(&self) -> Option<&CommandCall> {
        let call = self.call.as_ref().ok();
        call.filter(|_| self.refused.is_none())
    }
}

/// The fields of an object that a script returned. One that is `null` counts as left out.
pub(super) struct Fields<'a>(pub &'a BTreeMap<String, Data>);

impl<'a> Fields<'a> {
    pub fn get(&self, name: &str) -> Option<&'a Data> {
        self.0.get(name).filter(|value| **value != Data::Nil)
    }

    /// One line, cut after `longest` characters.
    pub fn text(&self, name: &str, longest: usize) -> Result<Option<String>, String> {
        match self.get(name) {
            None => Ok(None),
            Some(Data::String(text)) => Ok(Some(one_line(text, longest))),
            Some(_) => Err(format!("{name} must be text")),
        }
    }

    /// Like [`Self::text`], for a text that the item can't show without.
    pub fn words(&self, name: &str, longest: usize) -> Result<String, String> {
        let words = self.text(name, longest)?;
        let words = words.ok_or_else(|| format!("{name} is missing"))?;
        if words.is_empty() {
            return Err(format!("{name} is empty"));
        }
        Ok(words)
    }

    pub fn icon(&self) -> Result<Option<&'static Icon>, String> {
        let name = self.text("icon", MAX_TEXT)?;
        name.map(|name| icon(&name).ok_or_else(|| format!("there is no icon \"{name}\"")))
            .transpose()
    }

    /// Those that the shape `name` of the contract doesn't have.
    pub fn unknown_to(&self, name: &str) -> impl Iterator<Item = &'a String> + use<'a> {
        let shape = contract::shape(name);
        let fields = self.0.keys();
        fields.filter(move |field| !shape.is_some_and(|shape| shape.has(field)))
    }
}

/// What a status bar entry shows.
#[derive(Debug)]
pub(super) struct Status {
    /// Has no press, because the script may not be able to run it.
    pub item: StatusItem,
    pub press: Option<Press>,
}

/// What a script drew an entry from.
#[derive(Clone)]
pub(super) struct Basis {
    /// See [`Engine::version`](super::engine::Engine::version).
    version: u64,
    /// The identity of the theme.
    theme: u64,
    views: Vec<(View, u64)>,
    /// The keys of the values of `state`, each with the revision of its value.
    states: BTreeMap<String, u64>,
    pub ages: Ages,
}

impl Basis {
    pub fn new(version: u64, theme: u64, reading: Reading, shared: &Shared) -> Self {
        let views = reading.views.into_iter();
        let states = reading.states.into_iter();
        Self {
            version,
            theme,
            views: views
                .map(|view| (view, shared.snapshots.revision(view)))
                .collect(),
            states: states
                .map(|key| {
                    let revision = shared.states.revision(&key);
                    (key, revision)
                })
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
        let changed = |(key, revision): (&String, &u64)| shared.states.revision(key) != *revision;
        self.theme != theme
            || self.views.iter().any(moved)
            || self.states.iter().any(changed)
            || shared.is_old(&self.ages)
    }

    /// Leaves only what the draw of `origin` read.
    pub fn only(mut self, origin: &Origin) -> Self {
        self.views.retain(|(view, _)| origin.views.contains(view));
        self.states.retain(|key, _| origin.states.contains(key));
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
        for (key, revision) in &earlier.states {
            self.states.entry(key.clone()).or_insert(*revision);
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
        let mut drawn = script.running()?.status.iter();
        let (_, drawn) = drawn.find(|(drawn, _)| drawn == entry)?;
        match &drawn.item {
            Ok(status) => {
                let status = status.as_ref()?;
                let mut item = status.item.clone();
                item.press = status.press.as_ref().and_then(Press::allowed).cloned();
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

impl Shows for Status {
    const SLOT: &'static str = "status_bar";

    fn decode(data: &Data) -> Result<Decoded<Self>, String> {
        let fields = match data {
            Data::Nil => return Ok(Decoded::nothing()),
            Data::Map(fields) => Fields(fields),
            _ => return Err(NOT_AN_ITEM.to_owned()),
        };
        let words = fields.words("text", MAX_TEXT)?;
        let tone = match fields.text("tone", MAX_TEXT)? {
            Some(name) => tone(&name).ok_or_else(|| format!("there is no tone \"{name}\""))?,
            None => Tone::Neutral,
        };
        let text = |name: &str, longest: usize| {
            let text = fields.text(name, longest)?;
            Ok::<_, String>(text.filter(|text| !text.is_empty()))
        };
        let mut item = StatusItem::new(words).tone(tone);
        item.detail = text("detail", MAX_TEXT)?;
        item.label = text("label", MAX_WORDS)?;
        item.tooltip = text("tooltip", MAX_WORDS)?;
        let has_dot = |dot: &Data| dot.as_bool() != Some(false);
        item.mark = if let Some(icon) = fields.icon()? {
            Some(Mark::Icon(icon))
        } else if fields.get("dot").is_some_and(has_dot) {
            Some(Mark::Dot(tone))
        } else {
            fields.get("meter").map(meter).transpose()?
        };
        let press = Press::read(&fields)?;
        Ok(Decoded {
            unknown: fields.unknown_to("StatusItem").cloned().collect(),
            item: Some(Self { item, press }),
            warnings: Vec::new(),
        })
    }

    fn drawn(running: &mut Running) -> &mut Vec<(String, Drawn<Self>)> {
        &mut running.status
    }

    fn presses(&mut self) -> impl Iterator<Item = &mut Press> {
        self.press.iter_mut()
    }
}

impl<T> Decoded<T> {
    pub fn nothing() -> Self {
        Self {
            item: None,
            unknown: Vec::new(),
            warnings: Vec::new(),
        }
    }
}

fn meter(data: &Data) -> Result<Mark, String> {
    let units = |name: &str| {
        whole_number(data.get(name)).ok_or_else(|| format!("meter.{name} must be a whole number"))
    };
    Ok(Mark::Meter {
        used: units("used")?,
        capacity: units("capacity")?,
    })
}

pub(super) fn whole_number(data: &Data) -> Option<u64> {
    data.as_i64().and_then(|number| u64::try_from(number).ok())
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
        let decoded = Status::decode(&full).expect("an item");
        let Status { item, press } = decoded.item.expect("an item");
        assert!(item.text.starts_with("two lines word") && item.text.ends_with('…'));
        assert!(matches!(item.mark, Some(Mark::Dot(Tone::Bad))));
        let press = press.expect("a command");
        assert_eq!(press.call, Ok(ids::TASK_OPEN.on("core#12")));
        assert_eq!(decoded.unknown, ["colour"]);

        assert!(Status::decode(&Data::Nil).expect("nothing").item.is_none());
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
            assert_eq!(Status::decode(&data).expect_err(expected), expected);
        }
    }
}
