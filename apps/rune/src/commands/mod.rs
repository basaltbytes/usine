//! Commands: what a key, the palette, or a control can run, each under a stable ID.
//!
//! The app registers its own commands with [`Commands::register`] when it starts. A script uses
//! [`Commands::register_for`] at any time, and [`AppState::remove_owner`] takes back all it
//! registered. A page supplies the commands of its controls while it renders: see [`page`].

mod computers;
mod desktop_plugins;
mod destination;
pub(crate) mod diff;
mod dispatch;
mod first_party;
mod hints;
mod id;
pub mod ids;
mod keymap;
mod keys;
mod links;
pub(crate) mod page;
mod pages;
mod tabs;

#[cfg(test)]
mod tests;

pub(crate) use desktop_plugins::REVEAL_PLUGINS;
pub(crate) use dispatch::{OpensPage, Press, before_fields, dispatch, leave_page_focus};
pub(crate) use first_party::no_surface_over_page;
pub use id::{CommandCall, CommandId, InvalidCommandId};
pub use keymap::SkippedBinding;
pub(crate) use keymap::{StoppedBindings, is_plain, json_type};
pub use keys::KeyContext;
pub(crate) use pages::{
    binding_target, history_target, page_call, repository_target, rule_target, run_page_target,
    run_target, task_route, task_target,
};
pub(crate) use tabs::tab_target;

use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::rc::Rc;

use rune::{Chord, KeyEvent, Tx};
use usine_rune_core::config::{Experimental, Flag};

use crate::registry::{Owner, Registered, Registry};
use crate::state::AppState;
use keymap::{DefaultChord, Keymap};
use keys::{PageFocus, Surface};
use page::{PageCommand, Supplied};

/// Returns whether it did something. When it didn't, its key goes on to what has focus.
pub type Handler = Rc<dyn Fn(&mut AppState, &mut Tx) -> bool>;
type Shared<T> = Rc<dyn Fn(&AppState) -> T>;
type TargetHandler = Rc<dyn Fn(&mut AppState, &str, &mut Tx) -> bool>;
type TargetForm = Rc<dyn Fn(&str) -> bool>;
type FullTarget = Rc<dyn Fn(&AppState, &str) -> String>;
/// The path of a page in the web UI.
type Address = Rc<dyn Fn(&AppState, &str) -> Option<String>>;
/// Whether a command runs for a target, or without one.
type Accepts = Rc<dyn Fn(Option<&str>) -> bool>;
type KeyFilter = Rc<dyn Fn(&AppState, &KeyContext<'_>) -> bool>;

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
    Tabs,
    Destinations,
    Actions,
    Tasks,
    Runs,
}

impl Section {
    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::Page => "On this page",
            Self::Tabs => "Tabs",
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

/// Why the target of a call doesn't fit its command.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TargetError {
    Missing,
    /// The command takes none.
    Unexpected,
    Empty,
    /// The command can't read it.
    Malformed,
}

#[derive(Clone)]
enum Run {
    App(Handler),
    /// `targets` lists what the command accepts. Without it, the handler judges the target.
    /// `rows` lists what the palette shows in place of `targets`. `default` finds the item to act
    /// on for a call that names none.
    On {
        targets: Option<Shared<Vec<Target>>>,
        rows: Option<Shared<Vec<Target>>>,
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
    chords: Vec<DefaultChord>,
    repeats: bool,
    target_form: Option<TargetForm>,
    full_target: Option<FullTarget>,
    available: Shared<Availability>,
    when: KeyFilter,
    /// Whether a plugin can run it.
    open_to_plugins: bool,
    /// Whether a call can name a tab to open the page in.
    opens_page: bool,
    /// See [`Command::address`].
    address: Option<Address>,
    destination: Option<destination::FindsPage>,
    /// The feature that the command belongs to, and why it is refused while that is off.
    experimental: Option<(Flag, &'static str)>,
    keeps_key: Shared<bool>,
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
            when: Rc::new(|state, keys| !keys.held_by(state.palette_open)),
            open_to_plugins: false,
            opens_page: false,
            address: None,
            destination: None,
            experimental: None,
            keeps_key: Rc::new(|_| false),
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
            rows: None,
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

    /// Lists these items in the palette, for a command that accepts others too.
    fn rows(mut self, list: impl Fn(&AppState) -> Vec<Target> + 'static) -> Self {
        if let Run::On { rows, .. } = &mut self.run {
            *rows = Some(Rc::new(list));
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

    /// Runs the command again and again while its key is held. By default, a press runs it once.
    pub fn repeats(mut self) -> Self {
        self.repeats = true;
        self
    }

    /// Marks a command that opens a page through [`AppState::open_page`]. A press with Command, a
    /// middle press, and `tab.open` then open that page in a tab of its own.
    pub(crate) fn opens_page(mut self) -> Self {
        self.opens_page = true;
        self
    }

    /// Tells where the web UI has the page that the command opens. `link.copy` then copies its link.
    fn address(mut self, path: impl Fn(&AppState, &str) -> Option<String> + 'static) -> Self {
        self.address = Some(Rc::new(path));
        self
    }

    /// Makes the command a part of an experimental feature. While that is `off`, the palette leaves
    /// the command out, its default chords are free, and whoever runs it is refused with `reason`.
    fn experimental(mut self, flag: Flag, reason: &'static str) -> Self {
        self.experimental = Some((flag, reason));
        self
    }

    /// Why the command is refused while its experimental feature is off.
    fn refusal(&self, flags: &Experimental) -> Option<&'static str> {
        let (flag, reason) = self.experimental?;
        (!flags.is_on(flag)).then_some(reason)
    }

    /// Takes the command's key also while the command can't run, so that the key never reaches
    /// what is behind the app, such as the window.
    fn keeps_key(mut self, keeps: impl Fn(&AppState) -> bool + 'static) -> Self {
        self.keeps_key = Rc::new(keeps);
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

    /// Lets plugins run the command. Only for one that opens or arranges something.
    pub fn open_to_plugins(mut self) -> Self {
        self.open_to_plugins = true;
        self
    }

    /// Replaces when the command's chords work. By default they work while the palette is closed.
    pub fn when(mut self, when: impl Fn(&AppState, &KeyContext<'_>) -> bool + 'static) -> Self {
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
    /// The experimental features that are on, as in [`AppState`].
    experimental: Experimental,
    page: RefCell<Vec<PageCommand>>,
    /// See [`AppState::keys_revision`]. `None` until the view being built asks for it.
    keys_revision: Cell<Option<u64>>,
    scope: page::Scope,
    page_focus: PageFocus,
    /// The chord whose latest press a command took, and that command. Its repeats belong to that
    /// press.
    ran: Option<(Chord, CommandCall)>,
}

impl Default for Commands {
    /// The app's own commands with their default keys.
    fn default() -> Self {
        let mut commands = Self {
            registered: Registry::default(),
            keymap: Keymap::default(),
            experimental: Experimental::default(),
            page: RefCell::default(),
            keys_revision: Cell::default(),
            scope: page::Scope::default(),
            page_focus: PageFocus::default(),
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
        self.rebuild_keymap();
    }

    /// Removes a command of `owner`, and puts back the one it covered. Keys bound to it work
    /// again once it is back.
    pub fn unregister(&mut self, owner: &Owner, id: &CommandId) {
        self.registered.unregister(owner, &id.0);
        self.rebuild_keymap();
    }

    /// Removes the commands and key bindings of `owner`. See [`AppState::remove_owner`].
    pub(crate) fn remove_owner(&mut self, owner: &Owner) {
        self.registered.remove_owner(owner);
        self.keymap.remove_owner(owner);
        self.rebuild_keymap();
    }

    /// Lists and binds the commands of the features that are on, and refuses the others. Returns
    /// the bindings that this stops.
    pub(crate) fn set_experimental(&mut self, flags: Experimental) -> StoppedBindings {
        let before = (self.unresolved(), self.refused_in_scripts());
        self.experimental = flags;
        self.rebuild_keymap();
        let (mut keymap, mut scripts) = (self.unresolved(), self.refused_in_scripts());
        keymap.retain(|binding| !before.0.contains(binding));
        scripts.retain(|binding| !before.1.contains(binding));
        StoppedBindings { keymap, scripts }
    }

    /// Why the command `id` is refused whatever the app shows, because its experimental feature is
    /// off.
    pub(crate) fn refusal(&self, id: &CommandId) -> Option<&'static str> {
        self.get(id)?.refusal(&self.experimental)
    }

    /// The commands that `ev` can run, in the order to try them, and the chord that matched.
    fn resolve(&self, ev: &KeyEvent, tx: &Tx) -> Option<(Chord, &[CommandCall])> {
        self.keymap.resolve(ev, tx)
    }

    /// Whether a plugin can run the command `id`, or `None` when there is no such command.
    pub(crate) fn is_open_to_plugins(&self, id: &CommandId) -> Option<bool> {
        self.get(id).map(|command| command.open_to_plugins)
    }

    fn get(&self, id: &CommandId) -> Option<&Command> {
        self.registered.get(&id.0)
    }

    /// Whether `call` opens a page, so that it can name a tab to open it in.
    pub(crate) fn opens_page(&self, call: &CommandCall) -> bool {
        self.get(&call.id).is_some_and(|command| command.opens_page)
    }

    /// Where the web UI has the page of `call`, from the root of the instance.
    fn address(&self, call: &CommandCall, state: &AppState) -> Option<String> {
        let address = self.get(&call.id)?.address.as_ref()?;
        address(state, call.target.as_deref().unwrap_or_default())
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
        self.handler_on(Surface::Front, call, state)
    }

    /// The handler of `call` for a press on `surface`. A dialog in front holds back the page.
    fn handler_on(
        &self,
        surface: Surface,
        call: &CommandCall,
        state: &AppState,
    ) -> Option<Handler> {
        let dialog = surface == Surface::Front && crate::ui::shell::dialog_open(state);
        let command = self.get(&call.id)?;
        if command.refusal(&self.experimental).is_some() {
            return None;
        }
        let page = self.page.borrow();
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
        let listed = self.registered.iter();
        let listed: Vec<&Command> = listed
            .filter(|c| c.listed && c.refusal(&self.experimental).is_none())
            .collect();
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
    /// Checks the form of a target, whatever items there are now.
    fn check_target(&self, target: Option<&str>) -> Result<(), TargetError> {
        match (&self.run, target) {
            (Run::App(_) | Run::Page(PageTarget::None), Some(_)) => Err(TargetError::Unexpected),
            (Run::On { default: None, .. } | Run::Page(PageTarget::Required), None) => {
                Err(TargetError::Missing)
            }
            (_, None) => Ok(()),
            (_, Some("")) => Err(TargetError::Empty),
            (_, Some(target)) => match &self.target_form {
                Some(reads) if !reads(target) => Err(TargetError::Malformed),
                _ => Ok(()),
            },
        }
    }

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
                rows: Some(rows), ..
            }
            | Run::On {
                targets: Some(rows),
                ..
            } => entries.extend(
                rows(state)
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
