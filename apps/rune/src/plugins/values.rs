//! The values that scripts keep with `state`.
//!
//! They belong to [`HostedScript`](super::HostedScript), so they outlive a version of the script.
//! A script reads and sets them through the functions of this module, and the nodes that show one
//! read it each time the view is built.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::Rc;

use rune_psychoscript::{Host, HostCtx, LogLevel, Val};
use usine_rune_core::plugins::cut;

use super::api::Shared;
use super::log::ScriptLog;

/// How many states a script has in one run, and how many values the app keeps for it after its start.
pub(super) const MAX_STATES: usize = 1_000;
/// How long a text can be, in characters.
pub(super) const MAX_TEXT: usize = 10_000;

#[derive(Clone, Debug, PartialEq, Eq)]
enum Content {
    Text(Rc<str>),
    Switch(bool),
}

impl Content {
    fn read(ctx: &HostCtx<'_>, value: Val) -> Self {
        match value.as_bool() {
            Some(on) => Self::Switch(on),
            None => Self::Text(ctx.as_str(value).unwrap_or_default().into()),
        }
    }

    fn val(&self, ctx: &mut HostCtx<'_>) -> Val {
        match self {
            Self::Text(text) => ctx.new_str(text),
            Self::Switch(on) => Val::bool(*on),
        }
    }

    fn has_type_of(&self, other: &Self) -> bool {
        matches!(
            (self, other),
            (Self::Text(_), Self::Text(_)) | (Self::Switch(_), Self::Switch(_))
        )
    }
}

#[derive(Clone)]
struct Value {
    content: Content,
    revision: u64,
    /// The last run of the script that asked for it or set it.
    run: u64,
}

/// The values of a script at one time.
#[derive(Clone, Default)]
pub(super) struct Held {
    values: BTreeMap<String, Value>,
    last_revision: u64,
    /// The revision of every key without a value.
    cleared: u64,
}

impl Held {
    fn put(&mut self, key: &str, content: Content, run: u64) {
        self.last_revision += 1;
        let value = Value {
            content,
            revision: self.last_revision,
            run,
        };
        self.values.insert(key.to_owned(), value);
    }

    /// Lets go of the values that are too many, those of the earliest runs first. A run has no more
    /// states than fit, so the latest one loses none.
    fn trim(&mut self) {
        while self.values.len() > MAX_STATES {
            let oldest = self.values.iter().min_by_key(|(_, value)| value.run);
            let Some(key) = oldest.map(|(key, _)| key.clone()) else {
                return;
            };
            self.values.remove(&key);
        }
    }
}

/// The values of one script, whichever of its versions set them.
#[derive(Default)]
pub(super) struct Values(RefCell<Held>);

impl Values {
    /// Has every state start from its initial value again, also those of a version that still runs.
    pub fn clear(&self) {
        let mut held = self.0.borrow_mut();
        held.values.clear();
        held.last_revision += 1;
        held.cleared = held.last_revision;
    }

    /// Copies the values, for [`Self::restore`] after a version that doesn't start.
    pub fn held(&self) -> Held {
        self.0.borrow().clone()
    }

    pub fn restore(&self, held: Held) {
        self.0.replace(held);
    }
}

/// The states of one run of a script.
pub(super) struct States {
    values: Rc<Values>,
    /// See [`Kit::run`](super::engine::Kit::run).
    run: u64,
    log: Rc<RefCell<ScriptLog>>,
    /// Until then, a value that isn't from this run can be one that the script asks for next.
    started: Cell<bool>,
}

impl States {
    pub fn new(values: Rc<Values>, run: u64, log: Rc<RefCell<ScriptLog>>) -> Self {
        Self {
            values,
            run,
            log,
            started: Cell::new(false),
        }
    }

    /// Makes room for the new states of a script that started.
    pub fn start(&self) {
        self.started.set(true);
        self.values.0.borrow_mut().trim();
    }

    fn put(&self, held: &mut Held, key: &str, content: Content) {
        held.put(key, content, self.run);
        if self.started.get() {
            held.trim();
        }
    }

    /// Takes the value that `key` has from an earlier run, unless it has another type than
    /// `initial`.
    fn begin(&self, key: &str, initial: Content) {
        let mut held = self.values.0.borrow_mut();
        match held.values.get_mut(key) {
            Some(value) if value.content.has_type_of(&initial) => value.run = self.run,
            _ => self.put(&mut held, key, initial),
        }
    }

    /// `None` when the state has its initial value since [`Values::clear`].
    fn get(&self, key: &str) -> Option<Content> {
        let held = self.values.0.borrow();
        held.values.get(key).map(|value| value.content.clone())
    }

    fn set(&self, key: &str, content: Content) {
        // The same value again makes nothing draw.
        if self.get(key).as_ref() != Some(&content) {
            self.put(&mut self.values.0.borrow_mut(), key, content);
        }
    }

    /// Whether the state `key` is on. `initial` is what it starts from.
    pub fn is_on(&self, key: &str, initial: bool) -> bool {
        match self.get(key) {
            Some(Content::Switch(on)) => on,
            _ => initial,
        }
    }

    pub fn switch(&self, key: &str, on: bool) {
        self.set(key, Content::Switch(on));
    }

    /// Changes whenever the value of `key` does.
    pub fn revision(&self, key: &str) -> u64 {
        let held = self.values.0.borrow();
        let value = held.values.get(key);
        value.map_or(held.cleared, |value| value.revision)
    }

    /// Reads a value that the script gave for `key`, and cuts a long text.
    fn read(&self, ctx: &HostCtx<'_>, key: &str, value: Val) -> Content {
        let content = Content::read(ctx, value);
        let Content::Text(text) = &content else {
            return content;
        };
        let Some(start) = cut(text, MAX_TEXT) else {
            return content;
        };
        let words =
            format!("state \"{key}\" has more than 10,000 characters. The rest is left out.");
        self.log.borrow_mut().push_once(LogLevel::Warn, &words);
        Content::Text(start.into())
    }
}

/// Makes the functions of the host behind `state`, which has checked the keys and the types.
/// `beginState` returns what the state starts from, and `readState` nothing while it has that value
/// since a reset.
pub(super) fn functions(host: &mut Host<'_>, shared: &Rc<Shared>) -> [(&'static str, Val); 4] {
    let ctx = host.ctx();
    let key = |ctx: &HostCtx<'_>, value: Val| ctx.as_str(value).unwrap_or_default();
    let of = Rc::clone(shared);
    let begin = ctx.new_local_fn("beginState", move |ctx, args| {
        let key = key(ctx, args.get(0));
        let initial = of.states.read(ctx, &key, args.get(1));
        of.states.begin(&key, initial.clone());
        Ok(initial.val(ctx))
    });
    let of = Rc::clone(shared);
    let read = ctx.new_local_fn("readState", move |ctx, args| {
        let key = key(ctx, args.get(0));
        let content = of.states.get(&key);
        of.note_state(key);
        Ok(content.map_or(Val::UNDEFINED, |content| content.val(ctx)))
    });
    let of = Rc::clone(shared);
    let set = ctx.new_local_fn("setState", move |ctx, args| {
        let key = key(ctx, args.get(0));
        let content = of.states.read(ctx, &key, args.get(1));
        of.states.set(&key, content);
        Ok(Val::UNDEFINED)
    });
    [
        ("mostStates", Val::num(MAX_STATES as f64)),
        ("beginState", begin),
        ("readState", read),
        ("setState", set),
    ]
}
