//! Commands: what a key, the palette, or a control can run, each under a stable ID.
//!
//! The app registers its own commands with [`Commands::register`] when it starts. A script uses
//! [`Commands::register_for`] at any time, and [`AppState::remove_owner`] takes back all it
//! registered. A page supplies the commands of its controls while it renders: see [`page`].

mod computers;
pub(crate) mod diff;
mod dispatch;
mod first_party;
mod hints;
pub mod ids;
mod keymap;
pub(crate) mod page;
mod pages;

#[cfg(test)]
mod tests;

pub(crate) use dispatch::{Press, before_fields, dispatch};
pub use keymap::SkippedBinding;
pub(crate) use keymap::{is_plain, json_type};
pub(crate) use pages::{
    binding_target, history_target, page_call, repository_target, rule_target, run_page_target,
    run_target, task_route, task_target,
};

use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::fmt;
use std::rc::Rc;

use rune::{Chord, KeyEvent, Tx};
use serde_json::Value;

use crate::registry::{Owner, Registered, Registry};
use crate::state::AppState;
use keymap::Keymap;
use page::{PageCommand, Supplied};

/// Returns whether it did something. When it didn't, its key goes on to what has focus.
pub type Handler = Rc<dyn Fn(&mut AppState, &mut Tx) -> bool>;
type Shared<T> = Rc<dyn Fn(&AppState) -> T>;
type TargetHandler = Rc<dyn Fn(&mut AppState, &str, &mut Tx) -> bool>;
type TargetForm = Rc<dyn Fn(&str) -> bool>;
type FullTarget = Rc<dyn Fn(&AppState, &str) -> String>;
/// Whether a command runs for a target, or without one.
type Accepts = Rc<dyn Fn(Option<&str>) -> bool>;
type KeyContext = Rc<dyn Fn(&AppState, &Tx) -> bool>;

/// What a command's handler can return: whether it did something, or nothing when it always does.
pub trait Outcome {
    fn acted(self) -> bool;
}

impl Outcome for () {
    fn acted(self) -> bool {
        true
    }
}

impl Outcome for bool {
    fn acted(self) -> bool {
        self
    }
}

/// Lets a command open a page. Only this module can create one, so that a control can't open a page
/// by itself, past the command that a script puts in place of the app's.
pub(crate) struct CommandScope(());

/// A command's name, in the form `area.verb`.
///
/// A script puts its own name in place of the area, as in `acme.sync`, so that two scripts don't
/// cover each other's commands. IDs of slot entries follow the same rule.
///
/// To replace a command of the app, a script registers one with the app's ID. Each control, key,
/// and palette row of the app's command then runs the script's with the target it has, which a
/// command made with [`Command::new`] ignores.
///
/// The name can't hold a colon, which starts the target in `config.json`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct CommandId(Cow<'static, str>);

/// A command ID that is empty or holds a colon.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InvalidCommandId(String);

impl fmt::Display for InvalidCommandId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "invalid command ID \"{}\": use a name without a colon",
            self.0
        )
    }
}

impl std::error::Error for InvalidCommandId {}

impl CommandId {
    /// The ID of a constant. Use `CommandId::try_from` for a name that is read at run time.
    ///
    /// # Panics
    ///
    /// When the name is empty or holds a colon. In a constant, that is a compile error.
    pub const fn new(id: &'static str) -> Self {
        assert!(is_command_id(id), "a command ID is a name without a colon");
        Self(Cow::Borrowed(id))
    }

    /// The part before the first dot.
    pub(crate) fn area(&self) -> &str {
        self.0.split('.').next().unwrap_or_default()
    }

    /// This command on one item of a list, such as the lane that a task moves to.
    pub fn on(self, target: impl Into<String>) -> CommandCall {
        CommandCall {
            id: self,
            target: Some(target.into()),
        }
    }
}

const fn is_command_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b':' {
            return false;
        }
        i += 1;
    }
    !bytes.is_empty()
}

impl TryFrom<String> for CommandId {
    type Error = InvalidCommandId;

    fn try_from(id: String) -> Result<Self, InvalidCommandId> {
        if is_command_id(&id) {
            Ok(Self(Cow::Owned(id)))
        } else {
            Err(InvalidCommandId(id))
        }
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

/// Reads the form that `config.json` uses. The keymap reports an empty ID or target.
impl From<&str> for CommandCall {
    fn from(call: &str) -> Self {
        let (id, target) = match call.split_once(':') {
            Some((id, target)) => (id, Some(target.to_owned())),
            None => (call, None),
        };
        Self {
            id: CommandId(Cow::Owned(id.to_owned())),
            target,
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
    /// Without a target, the command acts on the first item that allows it, and on none while the
    /// page reports one of them [held](page::Takes::Held).
    Optional,
    Required,
}

#[derive(Clone)]
enum Run {
    App(Handler),
    /// `targets` lists what the command accepts. Without it, the handler judges the target.
    /// `default` finds the item to act on for a call that names none.
    On {
        targets: Option<Shared<Vec<Target>>>,
        default: Option<Shared<Option<String>>>,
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
    /// Each default chord, and the target it names.
    chords: Vec<(Chord, Option<String>)>,
    repeats: bool,
    target_form: Option<TargetForm>,
    full_target: Option<FullTarget>,
    available: Shared<Availability>,
    when: KeyContext,
    run: Run,
    /// See [`Command::off_page`].
    fallback: Option<TargetHandler>,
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
            repeats: false,
            target_form: None,
            full_target: None,
            available: Rc::new(|_| Availability::Available),
            when: Rc::new(|state, _| !state.palette_open),
            run,
            fallback: None,
        }
    }

    pub fn new<R: Outcome>(
        id: CommandId,
        title: impl Into<Cow<'static, str>>,
        run: impl Fn(&mut AppState, &mut Tx) -> R + 'static,
    ) -> Self {
        let run: Handler = Rc::new(move |state, tx| run(state, tx).acted());
        Self::from_run(id, title.into(), Run::App(run))
    }

    /// A command that acts on the target its caller names. The palette lists it once for each
    /// item of [`Self::targets`].
    pub fn on_target<R: Outcome>(
        id: CommandId,
        run: impl Fn(&mut AppState, &str, &mut Tx) -> R + 'static,
    ) -> Self {
        let run = Run::On {
            targets: None,
            default: None,
            run: Rc::new(move |state, target, tx| run(state, target, tx).acted()),
        };
        Self::from_run(id, Cow::Borrowed(""), run)
    }

    /// Declares a command that a page supplies through [`page`], so that a key can name it
    /// before the page opens.
    fn on_page(id: CommandId, target: PageTarget) -> Self {
        Self::from_run(id, Cow::Borrowed(""), Run::Page(target)).section(Section::Page)
    }

    /// Lets a caller name the target of a page command while no page on screen has it. `run` judges
    /// by the state of the app, because a hidden window keeps the page of its last render.
    fn off_page(mut self, run: impl Fn(&mut AppState, &str, &mut Tx) -> bool + 'static) -> Self {
        self.fallback = Some(Rc::new(run));
        self
    }

    /// Limits the command to these items.
    pub fn targets(mut self, list: impl Fn(&AppState) -> Vec<Target> + 'static) -> Self {
        if let Run::On { targets, .. } = &mut self.run {
            *targets = Some(Rc::new(list));
        }
        self
    }

    /// Lets a caller leave the target out. The command then acts on the item that `default` finds,
    /// and the palette lists it under its title while there is one.
    pub fn default_target(mut self, find: impl Fn(&AppState) -> Option<String> + 'static) -> Self {
        if let Run::On { default, .. } = &mut self.run {
            *default = Some(Rc::new(find));
        }
        self
    }

    /// Tells a target the command can read from a malformed one. The command doesn't run on the
    /// latter, and a key bound to it in `config.json` is reported when the file loads.
    pub fn target_form(mut self, reads: impl Fn(&str) -> bool + 'static) -> Self {
        self.target_form = Some(Rc::new(reads));
        self
    }

    /// Writes out what a target can leave out, for a command that reads several forms of one. Two
    /// targets with the same full form name the same item. Without this, only equal targets do.
    fn full_target(mut self, full: impl Fn(&AppState, &str) -> String + 'static) -> Self {
        self.full_target = Some(Rc::new(full));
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

    /// Adds a default chord. Hints show the first one. On a command that needs a target, use
    /// [`Self::chord_on`]: this chord is skipped, and stays free for other commands.
    pub fn chord(mut self, chord: Chord) -> Self {
        self.chords.push((chord, None));
        self
    }

    /// Adds a default chord that runs the command on `target`.
    pub fn chord_on(mut self, chord: Chord, target: impl Into<String>) -> Self {
        self.chords.push((chord, Some(target.into())));
        self
    }

    /// Runs the command again and again while its key is held. By default, a press runs it once.
    pub fn repeats(mut self) -> Self {
        self.repeats = true;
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

impl Registered for Command {
    fn id(&self) -> &str {
        &self.id.0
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
    registered: Registry<Command>,
    keymap: Keymap,
    page: RefCell<Vec<PageCommand>>,
    /// See [`AppState::keys_revision`]. `None` until the view being built asks for it.
    keys_revision: Cell<Option<u64>>,
    scope: page::Scope,
    /// The chord whose latest press ran a command, and that command. Its repeats belong to that
    /// press.
    ran: Option<(Chord, CommandCall)>,
}

impl Default for Commands {
    /// The app's own commands with their default keys.
    fn default() -> Self {
        let mut commands = Self {
            registered: Registry::default(),
            keymap: Keymap::default(),
            page: RefCell::default(),
            keys_revision: Cell::default(),
            scope: page::Scope::default(),
            ran: None,
        };
        for command in first_party::commands() {
            commands.register(command);
        }
        commands
    }
}

impl Commands {
    /// Adds a command of the app. See [`Self::register_for`].
    pub fn register(&mut self, command: Command) {
        self.register_for(Owner::App, command);
    }

    /// Adds a command of `owner`. It covers another owner's command with the same ID, along with
    /// that command's default chords, until its own owner removes it.
    ///
    /// Several commands can have the same default chord. A press runs the first one, in the order
    /// of registration, whose [`Command::when`] holds and that can run now.
    pub fn register_for(&mut self, owner: Owner, command: Command) {
        self.registered.register(owner, command);
        self.keymap.rebuild(&self.registered);
    }

    /// Removes a command of `owner`, and puts back the one it covered. Keys bound to it work
    /// again once it is back.
    pub fn unregister(&mut self, owner: &Owner, id: &CommandId) {
        self.registered.unregister(owner, &id.0);
        self.keymap.rebuild(&self.registered);
    }

    /// Removes the commands and key bindings of `owner`. See [`AppState::remove_owner`].
    pub(crate) fn remove_owner(&mut self, owner: &Owner) {
        self.registered.remove_owner(owner);
        self.keymap.remove_owner(owner);
        self.keymap.rebuild(&self.registered);
    }

    /// Binds a chord to a command from code. The binding goes before the default chords and an
    /// earlier binding of the same chord, and after the operator's own `keymap`. It can name a
    /// command that is registered later.
    pub fn bind(&mut self, owner: Owner, chord: Chord, call: impl Into<CommandCall>) {
        self.keymap.bind(owner, chord, call.into());
        self.keymap.rebuild(&self.registered);
    }

    /// Removes a binding of `owner`, and puts back what the chord ran before it.
    pub fn unbind(&mut self, owner: &Owner, chord: &Chord) {
        self.keymap.unbind(owner, chord);
        self.keymap.rebuild(&self.registered);
    }

    /// Applies the `keymap` object of `config.json` over the default chords and the bindings from
    /// code. Returns the entries that no command could make valid. [`Self::unresolved`] names the
    /// others that have no effect.
    pub fn set_keymap(&mut self, config: &Value) -> Vec<SkippedBinding> {
        self.keymap.configure(config, &self.registered)
    }

    /// The operator's bindings that don't fit the commands registered now. Each starts to work
    /// when a command that fits it is registered.
    pub fn unresolved(&self) -> Vec<SkippedBinding> {
        self.keymap.unresolved(&self.registered)
    }

    /// The bindings from code and the default chords that have no effect, and that the operator
    /// didn't override.
    pub fn unresolved_in_code(&self) -> Vec<SkippedBinding> {
        self.keymap.unresolved_in_code(&self.registered)
    }

    /// The commands that `ev` can run, in the order to try them, and the chord that matched.
    fn resolve(&self, ev: &KeyEvent, tx: &Tx) -> Option<(Chord, &[CommandCall])> {
        self.keymap.resolve(ev, tx)
    }

    fn get(&self, id: &CommandId) -> Option<&Command> {
        self.registered.get(&id.0)
    }

    /// The registered command that covers the page's own under `id`.
    pub(crate) fn cover_of_page(&self, id: &CommandId) -> Option<&Command> {
        let command = self.get(id)?;
        (!matches!(command.run, Run::Page(_))).then_some(command)
    }

    /// Whether `call` can run now.
    pub(crate) fn can_run(&self, call: &CommandCall, state: &AppState) -> bool {
        self.handler(call, state).is_some()
    }

    /// The handler of `call`, or `None` when it can't run now.
    fn handler(&self, call: &CommandCall, state: &AppState) -> Option<Handler> {
        let command = self.get(&call.id)?;
        let page = self.page.borrow();
        let dialog = crate::ui::shell::dialog_open(state);
        let call = &self.with_target(call, state, |id| page::first(&page, id, dialog).cloned())?;
        let accepts = command.accepts(names_page_item(&self.registered, call), state);
        if !accepts(call.target.as_deref()) {
            return None;
        }
        match &command.run {
            Run::App(run) => Some(run.clone()),
            Run::On { run, .. } => {
                let (run, target) = (run.clone(), call.target.clone()?);
                Some(Rc::new(move |s, tx| run(s, &target, tx)))
            }
            Run::Page(_) => match page::supplied(&page, call, dialog) {
                Supplied::Ready(run) => Some(run),
                Supplied::Blocked if state.draws_window() => None,
                Supplied::Blocked | Supplied::Missing => {
                    let (run, target) = (command.fallback.clone()?, call.target.clone()?);
                    Some(Rc::new(move |s, tx| run(s, &target, tx)))
                }
            },
        }
    }

    /// Adds the target that a press on the key of `call` acts on now to a call that leaves it out.
    /// Returns `None` when there is no such item. `first` finds the first item of the page that
    /// allows a command.
    fn with_target(
        &self,
        call: &CommandCall,
        state: &AppState,
        first: impl FnOnce(&CommandId) -> Option<CommandCall>,
    ) -> Option<CommandCall> {
        let command = self.get(&call.id)?;
        if call.target.is_some() || matches!(command.run, Run::App(_)) {
            return Some(call.clone());
        }
        if let Run::On {
            default: Some(find),
            ..
        } = &command.run
        {
            return Some(call.id.clone().on(find(state)?));
        }
        if page_target(&self.registered, &call.id) != Some(PageTarget::Optional) {
            return Some(call.clone());
        }
        let on_need = call.id.area() == ids::NEED_APPROVE.area();
        if on_need && crate::ui::overview_needs::asks_to_confirm(state) {
            return None;
        }
        first(&call.id)
    }

    /// The commands that cover one of a page, and what each accepts now.
    fn covers(&self, state: &AppState) -> Vec<(CommandId, Accepts)> {
        let commands = self.registered.covering();
        let covers = commands.filter(|command| {
            !matches!(command.run, Run::Page(_))
                && page_target(&self.registered, &command.id).is_some()
        });
        covers
            .map(|command| {
                let id = command.id.clone();
                let targeted = names_page_item(&self.registered, &id.clone().into());
                (id, command.accepts(targeted, state))
            })
            .collect()
    }

    /// Forgets what the previous render left: the commands of its page, and the revision of the
    /// keys.
    pub(crate) fn begin_view(&self) {
        self.set_page(Vec::new());
        self.keys_revision.set(None);
    }

    /// Replaces the commands that the page supplied in the previous render.
    pub(crate) fn set_page(&self, commands: Vec<PageCommand>) {
        self.page.replace(commands);
    }

    /// Adds the commands of a drawer that is open beside the page. See [`page::collect_drawer`].
    pub(crate) fn add_drawer(&self, drawer: Vec<PageCommand>) {
        page::cover(&mut self.page.borrow_mut(), drawer);
    }

    /// The palette's row for a command of the page. A command that covers it and lists rows of its
    /// own, or that isn't listed, leaves none.
    fn page_entry(&self, command: &PageCommand, state: &AppState) -> Option<Entry> {
        let mut entry = command.entry()?;
        let cover = entry.call.as_ref().and_then(|c| self.cover_of_page(&c.id));
        let Some(cover) = cover else {
            return Some(entry);
        };
        if !cover.listed || !matches!(cover.run, Run::On { targets: None, .. }) {
            return None;
        }
        entry.page = None;
        if !entry.enabled {
            return Some(entry);
        }
        if let Availability::Unavailable(reason) = (cover.available)(state) {
            entry.enabled = false;
            entry.subtitle = reason?;
            return Some(entry);
        }
        let runs = entry.call.as_ref().is_some_and(|c| self.can_run(c, state));
        runs.then_some(entry)
    }

    /// What the palette lists before a search, in the order it shows it.
    pub(crate) fn entries(&self, state: &AppState) -> Vec<Entry> {
        let mut entries: Vec<Entry> = self
            .page
            .borrow()
            .iter()
            .filter_map(|command| self.page_entry(command, state))
            .collect();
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

/// How a page declares the target of its command `id`, also while another command covers it.
fn page_target(commands: &Registry<Command>, id: &CommandId) -> Option<PageTarget> {
    commands
        .layers(&id.0)
        .find_map(|command| match command.run {
            Run::Page(target) => Some(target),
            _ => None,
        })
}

/// Whether a command with the ID of `call` takes a target, also while another command covers it.
/// A command without targets that covers one runs for any of them.
fn names_page_item(commands: &Registry<Command>, call: &CommandCall) -> bool {
    commands
        .layers(&call.id.0)
        .any(|command| match command.run {
            Run::App(_) => false,
            Run::On { .. } => true,
            Run::Page(target) => target != PageTarget::None,
        })
}

impl Command {
    /// What the command accepts now. `covers_targets` tells whether it covers one that takes a
    /// target.
    fn accepts(&self, covers_targets: bool, state: &AppState) -> Accepts {
        if (self.available)(state) != Availability::Available {
            return Rc::new(|_| false);
        }
        let run: Accepts = match &self.run {
            Run::App(_) => Rc::new(move |target| target.is_none() || covers_targets),
            Run::On { targets, .. } => {
                let items = targets.as_ref().map(|list| list(state));
                Rc::new(move |target| {
                    let listed = |items: &Vec<Target>| {
                        items.iter().any(|item| Some(item.id.as_str()) == target)
                    };
                    target.is_some() && items.as_ref().is_none_or(listed)
                })
            }
            Run::Page(_) => Rc::new(|_| true),
        };
        let Some(reads) = self.target_form.clone() else {
            return run;
        };
        Rc::new(move |target| target.is_none_or(|target| reads(target)) && run(target))
    }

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
            Run::On {
                default: Some(find),
                ..
            } if find(state).is_some() => entries.push(entry(
                self.id.clone().into(),
                (self.title)(state).into_owned(),
            )),
            Run::On { .. } | Run::Page(_) => {}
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
