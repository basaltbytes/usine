//! Commands: what a key, the palette, or a control can run, each under a stable ID.
//!
//! The app registers its own commands with [`Commands::register`] when it starts. Another source
//! of commands uses the same call at any time. A page supplies the commands of its controls while
//! it renders: see [`page`].

mod dispatch;
mod first_party;
pub mod ids;
mod keymap;
pub(crate) mod page;

#[cfg(test)]
mod tests;

pub(crate) use dispatch::{Press, before_fields, dispatch};
pub(crate) use first_party::{run_target, task_route, task_target};
pub use keymap::SkippedBinding;

use std::borrow::Cow;
use std::cell::RefCell;
use std::fmt;
use std::rc::Rc;

use rune::{Chord, KeyEvent, Tx};
use serde_json::Value;

use crate::state::AppState;
use keymap::Keymap;
use page::PageCommand;

pub type Handler = Rc<dyn Fn(&mut AppState, &mut Tx)>;
type Shared<T> = Rc<dyn Fn(&AppState) -> T>;
type TargetHandler = Rc<dyn Fn(&mut AppState, &str, &mut Tx)>;
type KeyContext = Rc<dyn Fn(&AppState, &Tx) -> bool>;

/// A command's name, in the form `area.verb`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct CommandId(Cow<'static, str>);

impl CommandId {
    pub const fn new(id: &'static str) -> Self {
        Self(Cow::Borrowed(id))
    }

    /// This command on one item of a list, such as the lane that a task moves to.
    pub fn on(self, target: impl Into<String>) -> CommandCall {
        CommandCall {
            id: self,
            target: Some(target.into()),
        }
    }
}

impl From<String> for CommandId {
    fn from(id: String) -> Self {
        Self(Cow::Owned(id))
    }
}

impl fmt::Display for CommandId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// A command and what it acts on, written `task.move:ready`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct CommandCall {
    pub id: CommandId,
    pub target: Option<String>,
}

impl From<CommandId> for CommandCall {
    fn from(id: CommandId) -> Self {
        Self { id, target: None }
    }
}

impl From<&str> for CommandCall {
    fn from(call: &str) -> Self {
        match call.split_once(':') {
            Some((id, target)) => CommandId::from(id.to_owned()).on(target),
            None => CommandId::from(call.to_owned()).into(),
        }
    }
}

impl fmt::Display for CommandCall {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.id.fmt(f)?;
        match &self.target {
            Some(target) => write!(f, ":{target}"),
            None => Ok(()),
        }
    }
}

/// Whether a command can run now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Availability {
    Available,
    /// The palette shows the reason. Without one, it leaves the command out.
    Unavailable(Option<String>),
}

impl From<bool> for Availability {
    fn from(available: bool) -> Self {
        if available {
            Self::Available
        } else {
            Self::Unavailable(None)
        }
    }
}

/// The palette's groups, in the order it shows them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Section {
    Page,
    Destinations,
    Actions,
    Tasks,
    Runs,
}

impl Section {
    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::Page => "On this page",
            Self::Destinations => "Destinations",
            Self::Actions => "Actions",
            Self::Tasks => "Tasks",
            Self::Runs => "Runs",
        }
    }
}

/// An item that a command acts on.
#[derive(Clone, Debug)]
pub struct Target {
    pub id: String,
    /// Names the command on this item in the palette.
    pub title: String,
}

/// Whether a key can name a page command without the item it acts on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PageTarget {
    /// The command acts on the page itself.
    None,
    /// Without a target, the command acts on the first item that allows it.
    Optional,
    Required,
}

#[derive(Clone)]
enum Run {
    App(Handler),
    /// `targets` lists what the command accepts. Without it, the handler judges the target.
    On {
        targets: Option<Shared<Vec<Target>>>,
        run: TargetHandler,
    },
    /// The page supplies the handler while it shows the control.
    Page(PageTarget),
}

#[derive(Clone)]
pub struct Command {
    id: CommandId,
    title: Shared<Cow<'static, str>>,
    subtitle: Cow<'static, str>,
    section: Section,
    listed: bool,
    chords: Vec<Chord>,
    available: Shared<Availability>,
    when: KeyContext,
    run: Run,
}

impl Command {
    fn from_run(id: CommandId, title: Cow<'static, str>, run: Run) -> Self {
        Self {
            id,
            title: Rc::new(move |_| title.clone()),
            subtitle: Cow::Borrowed(""),
            section: Section::Actions,
            listed: true,
            chords: Vec::new(),
            available: Rc::new(|_| Availability::Available),
            when: Rc::new(|state, _| !state.palette_open),
            run,
        }
    }

    pub fn new(
        id: CommandId,
        title: impl Into<Cow<'static, str>>,
        run: impl Fn(&mut AppState, &mut Tx) + 'static,
    ) -> Self {
        Self::from_run(id, title.into(), Run::App(Rc::new(run)))
    }

    /// A command that acts on the target its caller names. The palette lists it once for each
    /// item of [`Self::targets`].
    pub fn on_target(id: CommandId, run: impl Fn(&mut AppState, &str, &mut Tx) + 'static) -> Self {
        let run = Run::On {
            targets: None,
            run: Rc::new(run),
        };
        Self::from_run(id, Cow::Borrowed(""), run)
    }

    /// Declares a command that a page supplies through [`page`], so that a key can name it
    /// before the page opens.
    fn on_page(id: CommandId, target: PageTarget) -> Self {
        Self::from_run(id, Cow::Borrowed(""), Run::Page(target)).section(Section::Page)
    }

    /// Limits the command to these items.
    pub fn targets(mut self, list: impl Fn(&AppState) -> Vec<Target> + 'static) -> Self {
        if let Run::On { targets, .. } = &mut self.run {
            *targets = Some(Rc::new(list));
        }
        self
    }

    /// Replaces the title with one that follows the app's state.
    pub fn titled(mut self, title: impl Fn(&AppState) -> Cow<'static, str> + 'static) -> Self {
        self.title = Rc::new(title);
        self
    }

    pub fn subtitle(mut self, subtitle: impl Into<Cow<'static, str>>) -> Self {
        self.subtitle = subtitle.into();
        self
    }

    pub fn section(mut self, section: Section) -> Self {
        self.section = section;
        self
    }

    /// Leaves the command out of the palette.
    pub fn unlisted(mut self) -> Self {
        self.listed = false;
        self
    }

    /// Adds a default chord. Hints show the first one.
    pub fn chord(mut self, chord: Chord) -> Self {
        self.chords.push(chord);
        self
    }

    /// Limits when the command can run, whatever runs it.
    pub fn available<A: Into<Availability>>(
        mut self,
        available: impl Fn(&AppState) -> A + 'static,
    ) -> Self {
        self.available = Rc::new(move |state| available(state).into());
        self
    }

    /// Replaces when the command's chords work. By default they work while the palette is closed.
    pub fn when(mut self, when: impl Fn(&AppState, &Tx) -> bool + 'static) -> Self {
        self.when = Rc::new(when);
        self
    }
}

/// One row that the palette can show.
pub(crate) struct Entry {
    /// `None` for a refusal that covers several commands.
    pub call: Option<CommandCall>,
    /// The page's own handler. The other commands run by `call`.
    pub page: Option<Handler>,
    pub title: String,
    pub subtitle: String,
    pub section: Section,
    pub enabled: bool,
}

/// The registered commands, the keys that run them, and the commands of the page on screen.
pub struct Commands {
    registered: Vec<Command>,
    keymap: Keymap,
    page: RefCell<Vec<PageCommand>>,
}

impl Default for Commands {
    /// The app's own commands with their default keys.
    fn default() -> Self {
        let mut commands = Self {
            registered: Vec::new(),
            keymap: Keymap::default(),
            page: RefCell::default(),
        };
        for command in first_party::commands() {
            commands.register(command);
        }
        commands
    }
}

impl Commands {
    /// Adds a command, or replaces the one with the same ID. Of two commands with the same
    /// default chord, the one registered first keeps it.
    pub fn register(&mut self, command: Command) {
        match self.registered.iter_mut().find(|c| c.id == command.id) {
            Some(existing) => *existing = command,
            None => self.registered.push(command),
        }
        self.keymap.rebuild(&self.registered);
    }

    /// Removes a command. Keys bound to it in `config.json` work again once it is back.
    pub fn unregister(&mut self, id: &CommandId) {
        self.registered.retain(|command| command.id != *id);
        self.keymap.rebuild(&self.registered);
    }

    /// Applies the `keymap` object of `config.json` over the default chords. Returns the entries
    /// that it left out.
    pub fn set_keymap(&mut self, config: &Value) -> Vec<SkippedBinding> {
        self.keymap.configure(config, &self.registered)
    }

    /// The chord to show for a command, or `None` when no key runs it.
    pub fn chord(&self, call: impl Into<CommandCall>) -> Option<Chord> {
        self.keymap.chord(&call.into())
    }

    /// The command that `ev` runs, and the chord that matched.
    fn resolve(&self, ev: &KeyEvent, tx: &Tx) -> Option<(Chord, &CommandCall)> {
        self.keymap.resolve(ev, tx)
    }

    fn get(&self, id: &CommandId) -> Option<&Command> {
        self.registered.iter().find(|command| command.id == *id)
    }

    /// The handler of `call`, or `None` when it can't run now.
    fn handler(&self, call: &CommandCall, state: &AppState) -> Option<Handler> {
        let command = self.get(&call.id)?;
        if (command.available)(state) != Availability::Available {
            return None;
        }
        match (&command.run, &call.target) {
            (Run::App(run), None) => Some(run.clone()),
            (Run::On { targets, run }, Some(target)) => {
                let accepts = targets
                    .as_ref()
                    .is_none_or(|list| list(state).iter().any(|item| item.id == *target));
                let (run, target) = (run.clone(), target.clone());
                accepts.then(|| -> Handler { Rc::new(move |s, tx| run(s, &target, tx)) })
            }
            (Run::Page(target), _) => {
                let first = *target == PageTarget::Optional;
                let dialog = crate::ui::shell::dialog_open(state);
                page::handler(&self.page.borrow(), call, first, dialog)
            }
            _ => None,
        }
    }

    /// Replaces the commands that the page supplied in the previous render.
    pub(crate) fn set_page(&self, commands: Vec<PageCommand>) {
        self.page.replace(commands);
    }

    /// What the palette lists before a search, in the order it shows it.
    pub(crate) fn entries(&self, state: &AppState) -> Vec<Entry> {
        let mut entries: Vec<Entry> = self.page.borrow().iter().map(PageCommand::entry).collect();
        let listed: Vec<&Command> = self.registered.iter().filter(|c| c.listed).collect();
        let per_item = |command: &&Command| matches!(command.run, Run::On { .. });
        for group in listed.chunk_by(|a, b| per_item(a) && per_item(b)) {
            let start = entries.len();
            for command in group {
                command.list(state, &mut entries);
            }
            if group.iter().any(per_item) {
                group_by_target(&mut entries[start..]);
            }
        }
        entries.sort_by_key(|entry| entry.section);
        entries
    }
}

impl Command {
    fn list(&self, state: &AppState, entries: &mut Vec<Entry>) {
        let (enabled, reason) = match (self.available)(state) {
            Availability::Available => (true, None),
            Availability::Unavailable(Some(reason)) => (false, Some(reason)),
            Availability::Unavailable(None) => return,
        };
        let entry = |call: CommandCall, title: String| Entry {
            call: Some(call),
            page: None,
            title,
            subtitle: reason
                .clone()
                .unwrap_or_else(|| self.subtitle.clone().into_owned()),
            section: self.section,
            enabled,
        };
        match &self.run {
            Run::App(_) => entries.push(entry(
                self.id.clone().into(),
                (self.title)(state).into_owned(),
            )),
            Run::On {
                targets: Some(targets),
                ..
            } => entries.extend(
                targets(state)
                    .into_iter()
                    .map(|target| entry(self.id.clone().on(target.id), target.title)),
            ),
            Run::On { targets: None, .. } | Run::Page(_) => {}
        }
    }
}

/// Puts the commands on one item together, with the items in the order they first appear.
fn group_by_target(entries: &mut [Entry]) {
    let mut order: Vec<Option<String>> = Vec::new();
    let target = |entry: &Entry| entry.call.as_ref().and_then(|call| call.target.clone());
    for entry in entries.iter() {
        let target = target(entry);
        if !order.contains(&target) {
            order.push(target);
        }
    }
    entries.sort_by_key(|entry| {
        let target = target(entry);
        order.iter().position(|item| *item == target)
    });
}
