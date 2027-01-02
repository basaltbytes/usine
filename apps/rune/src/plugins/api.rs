//! The functions that a script can call. `host.js` and `ui.js` build the modules of the contract from
//! them, and `console.js` the console.
//!
//! A script calls these while the app waits for it, so none of them can reach
//! [`AppState`](crate::state::AppState). They read [`Snapshots`] and put what the script asks for
//! in a queue.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::time::Duration;

use rune::Chord;
use rune::time::{Instant, now};
use rune_psychoscript::{Completer, Data, Host, HostCtx, JsError, JsFn, JsResult, JsVal, Val};
use serde_json::Value;
use usine_rune_core::config::is_id_like;
use usine_rune_core::plugins::contract::{self, SlotUse};
use usine_rune_core::plugins::{ScriptId, cut, is_script_id, one_line};

use super::engine::TIME_LIMIT;
use super::faults::{HOST_FILE, Thrown};
use super::fetch::{self, Asked};
use super::nodes::{self, Look};
use super::snapshots::{Snapshots, View};
use super::version::UnknownFields;
use crate::commands::CommandCall;
use crate::state::{duration_label_web, group_digits, relative_time_at};

/// How many requests of a script wait for the host at the most. A handler can ask for more in a
/// loop, and no limit of the engine covers the work of the app.
const MAX_REQUESTS: usize = 32;
pub(super) const TOO_MANY_REQUESTS: &str =
    "Requests left out: a script has at most 32 at the same time";
/// The longest command ID that the app reads from a script, with the target after its colon.
const MAX_COMMAND_BYTES: usize = 512;
/// How much of a longer ID its refusal shows, in characters.
const SHOWN_COMMAND: usize = 60;

/// How much the app shows of a text that can hold a whole file, in characters.
const MAX_CHARACTERS: usize = 200_000;

/// What a script asks of the app. The host serves it once the script has returned.
pub(super) enum Request {
    Run {
        /// The error says why the app doesn't read the command ID.
        call: Result<CommandCall, String>,
        done: Completer,
    },
    Toast {
        text: String,
        tone: String,
    },
}

/// A command of the script that threw, at once or in its promise.
pub(super) struct Failure {
    pub command: String,
    /// The title that the command had when it was asked for.
    pub title: String,
    pub message: String,
}

/// What `commands.run` resolves to: whether the command ran, or why not.
pub(super) fn answer(refusal: Option<String>) -> Data {
    let ran = Data::Bool(refusal.is_none());
    let reason = refusal.map_or(Data::Nil, Data::String);
    Data::Map([("ran".to_owned(), ran), ("reason".to_owned(), reason)].into())
}

/// Reads a command ID that a script gave. `target` replaces the one in the ID. The error says that
/// the ID is too long.
pub(super) fn read_call(id: &str, target: Option<String>) -> Result<CommandCall, String> {
    if id.len() > MAX_COMMAND_BYTES {
        return Err(format!(
            "The command ID \"{}\" has {} bytes. Use at most {MAX_COMMAND_BYTES}.",
            one_line(id, SHOWN_COMMAND),
            id.len()
        ));
    }
    let mut call = CommandCall::from(id);
    if target.is_some() {
        call.target = target;
    }
    Ok(call)
}

/// The times that a script asked for, and the ages that it got for them.
pub(super) type Ages = BTreeMap<String, String>;

/// What a script read while it drew an entry.
#[derive(Default)]
pub(super) struct Reading {
    pub views: Vec<View>,
    pub ages: Ages,
}

/// What the draw read that made a list. The rows of the list can hold it, also when the script has
/// drawn the card again since.
#[derive(Clone, Default)]
pub(super) struct Origin {
    pub views: Vec<View>,
    pub times: BTreeSet<String>,
}

/// Why a row can't show.
pub(super) struct RowFailure {
    /// The error as the log shows it.
    pub logged: String,
    /// `None` when the engine can't show what the script returned.
    pub thrown: Option<Thrown>,
    pub origin: Origin,
}

/// What a script did in the rows of its lists, which the app builds after the draw. The numbers are
/// those of the cards.
#[derive(Default)]
struct Rows {
    /// The card whose row the script builds now.
    of: Cell<Option<u64>>,
    /// The card whose row the app takes from the script, also once the script has returned it.
    open: Cell<Option<u64>>,
    /// That of the list whose row the app took last.
    origin: RefCell<Origin>,
    ages: RefCell<BTreeMap<u64, RowAges>>,
    failures: RefCell<BTreeMap<u64, RowFailure>>,
}

/// The ages that the rows of a card show.
#[derive(Default)]
struct RowAges {
    /// Those in the rows that were built since the card last drew.
    own: Ages,
    /// Those in earlier rows, which the engine can still show.
    earlier: Ages,
}

/// How long the script drew its cards and their rows since the last frame.
#[derive(Default)]
struct Drawing {
    before: Cell<Duration>,
    /// When the call began that draws now.
    since: Cell<Option<Instant>>,
}

/// A copy of a view in the script's own memory.
struct Copy {
    revision: u64,
    value: JsVal,
}

/// What the functions of one script share with the host.
pub(super) struct Shared {
    pub snapshots: Rc<Snapshots>,
    requests: RefCell<Vec<Request>>,
    /// Each run of a command adds one at the most, so these need no limit. They don't wait among
    /// `requests`, which can be full.
    failures: RefCell<Vec<Failure>>,
    pub fetches: Asked,
    /// Whether the script asked for more than [`MAX_REQUESTS`] since the host last looked.
    pub asked_too_much: Cell<bool>,
    /// Whether `init.js` added or removed something since the host last looked.
    pub changed: Cell<bool>,
    /// Whether the script writes to its console now. The engine reports errors the same way.
    pub prints: Cell<bool>,
    /// The listeners for each view, in the order in which the script added them.
    listeners: [RefCell<Vec<u32>>; View::ALL.len()],
    reading: RefCell<Option<Reading>>,
    /// What the last draw threw, until the host takes it.
    thrown: RefCell<Option<Thrown>>,
    /// Whether the last draw returned a list that the app scrolls below the header of a page.
    pub fills_page: Cell<bool>,
    rows: Rows,
    drawing: Drawing,
    pub look: Look,
    copies: RefCell<[Option<Copy>; View::ALL.len()]>,
    calls: RefCell<Option<Calls>>,
}

/// The functions of `host.js` that the app calls.
#[derive(Clone)]
pub(super) struct Calls {
    pub listed: JsFn,
    pub run: JsFn,
    pub show: JsFn,
    pub draw: JsFn,
    pub notify: JsFn,
    pub adopt: JsFn,
}

impl Shared {
    pub fn new(snapshots: Rc<Snapshots>, look: Look, fetches: Asked) -> Self {
        Self {
            snapshots,
            requests: RefCell::default(),
            failures: RefCell::default(),
            fetches,
            asked_too_much: Cell::default(),
            changed: Cell::default(),
            prints: Cell::default(),
            listeners: Default::default(),
            reading: RefCell::default(),
            thrown: RefCell::default(),
            fills_page: Cell::default(),
            rows: Rows::default(),
            drawing: Drawing::default(),
            look,
            copies: RefCell::default(),
            calls: RefCell::default(),
        }
    }

    pub fn calls(&self) -> Option<Calls> {
        self.calls.borrow().clone()
    }

    pub fn listeners(&self, view: View) -> Vec<u32> {
        self.listeners[view as usize].borrow().clone()
    }

    fn ask(&self, request: Request) {
        let mut requests = self.requests.borrow_mut();
        if requests.len() < MAX_REQUESTS {
            return requests.push(request);
        }
        self.asked_too_much.set(true);
        if let Request::Run { done, .. } = request {
            done.complete(answer(Some(TOO_MANY_REQUESTS.to_owned())));
        }
    }

    pub fn take_requests(&self) -> Vec<Request> {
        self.requests.take()
    }

    pub fn take_failures(&self) -> Vec<Failure> {
        self.failures.take()
    }

    /// Makes a call that draws a card or a row, and counts its time.
    pub fn while_drawing<T>(&self, call: impl FnOnce() -> T) -> T {
        self.drawing.since.set(Some(now()));
        let result = call();
        self.drawing.before.set(self.time_drawn());
        self.drawing.since.set(None);
        self.rows.open.set(None);
        result
    }

    fn time_drawn(&self) -> Duration {
        let since = self.drawing.since.get();
        self.drawing.before.get() + since.map_or(Duration::ZERO, |since| since.elapsed())
    }

    /// Whether the cards can still draw in this frame. The next one stops a script without time.
    pub fn has_time(&self) -> bool {
        self.time_drawn() <= TIME_LIMIT
    }

    /// Gives the cards the time of a new frame. Returns whether that of the last one was enough.
    pub fn end_frame(&self) -> bool {
        let had_time = self.has_time();
        self.drawing.before.take();
        had_time
    }

    /// Notes what the script reads until [`Self::end_reading`].
    pub fn start_reading(&self) {
        self.reading.replace(Some(Reading::default()));
    }

    pub fn end_reading(&self) -> Reading {
        self.reading.take().unwrap_or_default()
    }

    /// Whether the host has something to do for the script in the next frame.
    pub fn has_news(&self) -> bool {
        self.changed.get()
            || !self.requests.borrow().is_empty()
            || !self.failures.borrow().is_empty()
            || !self.rows.failures.borrow().is_empty()
    }

    /// Whether an age that a row of the card `number` shows is another one now.
    pub fn has_old_rows(&self, number: u64) -> bool {
        let ages = self.rows.ages.borrow();
        ages.get(&number)
            .is_some_and(|rows| self.is_old(&rows.own) || self.is_old(&rows.earlier))
    }

    pub fn is_old(&self, ages: &Ages) -> bool {
        let now = self.snapshots.now();
        ages.iter()
            .any(|(time, age)| relative_time_at(time, now) != *age)
    }

    pub fn row_ages(&self, number: u64) -> Ages {
        let ages = self.rows.ages.borrow();
        let rows = ages.get(&number).into_iter();
        rows.flat_map(|rows| rows.earlier.iter().chain(&rows.own))
            .map(|(time, age)| (time.clone(), age.clone()))
            .collect()
    }

    /// Notes that the card `number` drew again and can still show its rows from before.
    pub fn keep_rows(&self, number: u64) {
        if let Some(rows) = self.rows.ages.borrow_mut().get_mut(&number) {
            rows.earlier.append(&mut rows.own);
        }
    }

    /// Forgets the ages of the rows of a card whose rows are all built again.
    pub fn forget_rows(&self, number: u64) {
        self.rows.ages.borrow_mut().remove(&number);
    }

    /// Forgets the ages of the rows from before the last draw of a card, which it shows no longer.
    pub fn forget_earlier_rows(&self, number: u64) {
        if let Some(rows) = self.rows.ages.borrow_mut().get_mut(&number) {
            rows.earlier.clear();
        }
    }

    pub fn take_thrown(&self) -> Option<Thrown> {
        self.thrown.take()
    }

    /// The cards whose rows threw, with the first error of each.
    pub fn take_row_failures(&self) -> BTreeMap<u64, RowFailure> {
        self.rows.failures.take()
    }

    /// Notes why the engine can't show the row that it takes now. Returns whether there is one.
    pub fn fail_open_row(&self, problem: &str) -> bool {
        let Some(card) = self.rows.open.get() else {
            return false;
        };
        self.fail_row(card, problem.to_owned(), None);
        true
    }

    /// Keeps the first error of the rows of `card`.
    fn fail_row(&self, card: u64, logged: String, thrown: Option<Thrown>) {
        let mut failures = self.rows.failures.borrow_mut();
        failures.entry(card).or_insert_with(|| RowFailure {
            logged,
            thrown,
            origin: self.rows.origin.borrow().clone(),
        });
    }

    fn note_age(&self, time: String, age: String) {
        if let Some(reading) = self.reading.borrow_mut().as_mut() {
            reading.ages.insert(time, age);
        } else if let Some(card) = self.rows.of.get() {
            let mut ages = self.rows.ages.borrow_mut();
            ages.entry(card).or_default().own.insert(time, age);
        }
    }

    /// Returns the script's copy of `view`, which it can't change.
    fn view(&self, ctx: &mut HostCtx<'_>, view: View) -> Val {
        if let Some(reading) = self.reading.borrow_mut().as_mut()
            && !reading.views.contains(&view)
        {
            reading.views.push(view);
        }
        let snapshot = self.snapshots.get(view);
        let mut copies = self.copies.borrow_mut();
        let copy = &mut copies[view as usize];
        if let Some(copy) = copy.as_ref().filter(|c| c.revision == snapshot.revision) {
            return copy.value.val(ctx);
        }
        let value = frozen(ctx, &snapshot.value);
        *copy = JsVal::pin(ctx, value).map(|value| Copy {
            revision: snapshot.revision,
            value,
        });
        value
    }
}

fn frozen(ctx: &mut HostCtx<'_>, value: &Value) -> Val {
    match value {
        Value::Null => Val::NULL,
        Value::Bool(value) => Val::bool(*value),
        Value::Number(number) => Val::num(number.as_f64().unwrap_or(f64::NAN)),
        Value::String(text) => ctx.new_str(text),
        Value::Array(items) => {
            let list = ctx.new_array(items.len());
            for item in items {
                let item = frozen(ctx, item);
                ctx.array_push(list, item);
            }
            ctx.obj_freeze(list);
            list
        }
        Value::Object(fields) => {
            let object = ctx.new_object(fields.len());
            for (name, field) in fields {
                let field = frozen(ctx, field);
                ctx.obj_set_str(object, name, field);
            }
            ctx.obj_freeze(object);
            object
        }
    }
}

/// Gives a new engine the modules and globals of the contract.
pub(super) fn install(
    host: &mut Host<'_>,
    shared: &Rc<Shared>,
    is_users: bool,
    unknown: UnknownFields,
) -> JsResult<()> {
    let functions = functions(host, shared, is_users)?;
    let engine_nodes = host.get_module("@rune/ui").unwrap_or(Val::UNDEFINED);
    let ctx = host.ctx();
    ctx.obj_set_str(functions, "engineNodes", engine_nodes);
    let is_strict = Val::bool(unknown == UnknownFields::Refuse);
    ctx.obj_set_str(functions, "isStrict", is_strict);
    let shapes = nodes::shapes().map(|shape| {
        let fields = shape.fields.iter().map(|field| Value::from(field.name));
        (shape.name.to_owned(), fields.collect())
    });
    let props = frozen(ctx, &Value::Object(shapes.collect()));
    ctx.obj_set_str(functions, "props", props);
    // The engine reads a frozen style only once.
    let styles = frozen(ctx, &nodes::text_styles(&shared.look.theme()));
    ctx.obj_set_str(functions, "textStyles", styles);
    let made = ctx
        .eval_module(include_str!("console.js"), HOST_FILE)
        .and_then(|make| {
            ctx.obj_set_str(functions, "makeConsole", make);
            ctx.eval_module(include_str!("ui.js"), HOST_FILE)
        })
        .and_then(|make| {
            ctx.obj_set_str(functions, "makeUi", make);
            ctx.eval_module(include_str!("host.js"), HOST_FILE)
        })
        .and_then(|make| ctx.call_fn_val(make, Val::UNDEFINED, &[functions]))
        .map_err(|error| JsError::runtime(ctx.format_val(error)))?;

    let mut call = |name: &str| {
        let function = ctx.obj_get_str(made, name).and_then(|f| JsFn::pin(ctx, f));
        function.ok_or_else(|| JsError::runtime(format!("host.js has no {name}")))
    };
    shared.calls.replace(Some(Calls {
        listed: call("listed")?,
        run: call("run")?,
        show: call("show")?,
        draw: call("draw")?,
        notify: call("notify")?,
        adopt: call("adopt")?,
    }));

    for (name, value) in fields(ctx, made, "modules") {
        host.register_module(&name, value);
    }
    let globals = fields(host.ctx(), made, "globals");
    for (name, value) in globals {
        host.global(&name, value);
    }
    Ok(())
}

fn fields(ctx: &HostCtx<'_>, object: Val, name: &str) -> Vec<(String, Val)> {
    let mut fields = Vec::new();
    if let Some(object) = ctx.obj_get_str(object, name) {
        ctx.obj_for_each(object, |name, value| fields.push((name.to_owned(), value)));
    }
    fields
}

fn functions(host: &mut Host<'_>, shared: &Rc<Shared>, is_users: bool) -> JsResult<Val> {
    let queue = Rc::clone(shared);
    let run = host.async_function("run", move |ctx, args, done| {
        let argument = |at: usize| args.get(at).and_then(|value| ctx.as_str(*value));
        let call = read_call(&argument(0).unwrap_or_default(), argument(1));
        queue.ask(Request::Run { call, done });
        Ok(())
    })?;

    let fetches = fetch::functions(host, shared)?;

    let ctx = host.ctx();
    let object = ctx.new_object(16);
    ctx.obj_set_str(object, "run", run);
    for (name, function) in fetches {
        ctx.obj_set_str(object, name, function);
    }
    ctx.obj_set_str(object, "isUsers", Val::bool(is_users));
    ctx.obj_set_str(object, "mostCharacters", Val::num(MAX_CHARACTERS as f64));

    let queue = Rc::clone(shared);
    let toast = ctx.new_local_fn("toast", move |ctx, args| {
        queue.ask(Request::Toast {
            text: text(ctx, args.get(0)),
            tone: text(ctx, args.get(1)),
        });
        Ok(Val::UNDEFINED)
    });
    let failures = Rc::clone(shared);
    let failed = ctx.new_local_fn("failed", move |ctx, args| {
        failures.failures.borrow_mut().push(Failure {
            command: text(ctx, args.get(0)),
            title: text(ctx, args.get(1)),
            message: ctx.format_val(args.get(2)),
        });
        Ok(Val::UNDEFINED)
    });
    let drawing = Rc::clone(shared);
    let draws = ctx.new_local_fn("draws", move |_, _| {
        Ok(Val::bool(drawing.reading.borrow().is_some()))
    });
    let marked = Rc::clone(shared);
    let changed = ctx.new_local_fn("changed", move |_, _| {
        marked.changed.set(true);
        Ok(Val::UNDEFINED)
    });
    let printing = Rc::clone(shared);
    let prints = ctx.new_local_fn("prints", move |_, args| {
        printing.prints.set(args.get(0).as_bool() == Some(true));
        Ok(Val::UNDEFINED)
    });
    let shown = ctx.new_local_fn("shown", |ctx, args| {
        let shown = ctx.format_val(args.get(0));
        Ok(ctx.new_str(&shown))
    });
    let added = Rc::clone(shared);
    let listens = ctx.new_local_fn("listens", move |ctx, args| {
        let view = View::from_name(&text(ctx, args.get(0)));
        if let (Some(view), Some(id)) = (view, args.get(1).as_u32()) {
            added.listeners[view as usize].borrow_mut().push(id);
        }
        Ok(Val::UNDEFINED)
    });
    let removed = Rc::clone(shared);
    let ignores = ctx.new_local_fn("ignores", move |ctx, args| {
        let view = View::from_name(&text(ctx, args.get(0)));
        if let (Some(view), Some(id)) = (view, args.get(1).as_u32()) {
            let mut listeners = removed.listeners[view as usize].borrow_mut();
            listeners.retain(|listener| *listener != id);
        }
        Ok(Val::UNDEFINED)
    });
    let read = Rc::clone(shared);
    let view = ctx.new_local_fn("view", move |ctx, args| {
        let view = View::from_name(&text(ctx, args.get(0)));
        Ok(view.map_or(Val::NULL, |view| read.view(ctx, view)))
    });
    let read = Rc::clone(shared);
    let relative = ctx.new_local_fn("relativeTime", move |ctx, args| {
        let time = text(ctx, args.get(0));
        let age = relative_time_at(&time, read.snapshots.now());
        let value = ctx.new_str(&age);
        read.note_age(time, age);
        Ok(value)
    });
    let of = Rc::clone(shared);
    let row = ctx.new_local_fn("row", move |_, args| {
        let card = args.get(0).as_u32().map(u64::from);
        of.rows.of.set(card);
        // A list can also ask for the key of a row while the card itself draws.
        if card.is_some() && of.reading.borrow().is_none() {
            of.rows.open.set(card);
        }
        Ok(Val::UNDEFINED)
    });
    let from = Rc::clone(shared);
    let rows_of = ctx.new_local_fn("rowsOf", move |ctx, args| {
        let texts = |list: Val| -> Vec<String> {
            let count = ctx.array_len(list).unwrap_or(0);
            let items = (0..count).filter_map(|at| ctx.array_get(list, at));
            items.map(|item| text(ctx, item)).collect()
        };
        let views = texts(args.get(0));
        from.rows.origin.replace(Origin {
            views: views.iter().filter_map(|v| View::from_name(v)).collect(),
            times: texts(args.get(1)).into_iter().collect(),
        });
        Ok(Val::UNDEFINED)
    });
    let timed = Rc::clone(shared);
    let has_time = ctx.new_local_fn("hasTime", move |_, _| Ok(Val::bool(timed.has_time())));
    let failures = Rc::clone(shared);
    let row_failed = ctx.new_local_fn("rowFailed", move |ctx, args| {
        if let Some(card) = args.get(0).as_u32() {
            let logged = ctx.format_val(args.get(1));
            let thrown = thrown(ctx, args.get(1), args.get(2), args.get(3));
            failures.fail_row(card.into(), logged, Some(thrown));
        }
        Ok(Val::UNDEFINED)
    });
    let failures = Rc::clone(shared);
    let draw_failed = ctx.new_local_fn("drawFailed", move |ctx, args| {
        let thrown = thrown(ctx, args.get(0), args.get(1), args.get(2));
        failures.thrown.replace(Some(thrown));
        Ok(Val::UNDEFINED)
    });
    let filling = Rc::clone(shared);
    let fills_page = ctx.new_local_fn("fillsPage", move |_, _| {
        filling.fills_page.set(true);
        Ok(Val::UNDEFINED)
    });
    let duration = ctx.new_local_fn("duration", |ctx, args| {
        let milliseconds = args.get(0).as_f64().unwrap_or(0.0);
        // Not a number and what is below zero become zero.
        Ok(ctx.new_str(&duration_label_web(milliseconds as u64)))
    });
    let number = ctx.new_local_fn("number", |ctx, args| {
        let value = args.get(0).as_f64().unwrap_or(f64::NAN);
        Ok(ctx.new_str(&with_separators(value)))
    });
    let cut = ctx.new_local_fn("cut", |ctx, args| {
        let whole = text(ctx, args.get(0));
        let start = cut(&whole, MAX_CHARACTERS);
        Ok(start.map_or(Val::NULL, |start| ctx.new_str(start)))
    });
    let problem = ctx.new_local_fn("problem", |ctx, args| {
        let kind = text(ctx, args.get(0));
        Ok(match problem(ctx, &kind, args.get(1)) {
            Some(problem) => ctx.new_str(&problem),
            None => Val::NULL,
        })
    });
    for (name, function) in [
        ("toast", toast),
        ("failed", failed),
        ("draws", draws),
        ("changed", changed),
        ("prints", prints),
        ("shown", shown),
        ("listens", listens),
        ("ignores", ignores),
        ("view", view),
        ("relativeTime", relative),
        ("row", row),
        ("rowsOf", rows_of),
        ("hasTime", has_time),
        ("rowFailed", row_failed),
        ("drawFailed", draw_failed),
        ("fillsPage", fills_page),
        ("duration", duration),
        ("number", number),
        ("cut", cut),
        ("problem", problem),
    ] {
        ctx.obj_set_str(object, name, function);
    }
    Ok(object)
}

fn text(ctx: &HostCtx<'_>, value: Val) -> String {
    ctx.as_str(value).unwrap_or_default()
}

/// Reads what a draw or a row threw, while the script still has the value. `header` is the text
/// before the frames in the `stack` of an `Error`, and `shown` its text for the user. Both are
/// undefined for any other value.
fn thrown(ctx: &mut HostCtx<'_>, value: Val, header: Val, shown: Val) -> Thrown {
    let field = |ctx: &HostCtx<'_>, name: &str| {
        let field = ctx.obj_get_str(value, name);
        field.and_then(|field| ctx.as_str(field))
    };
    if let (Some(header), Some(text)) = (ctx.as_str(header), ctx.as_str(shown)) {
        let stack = field(ctx, "stack").unwrap_or_default();
        return Thrown::Error {
            header,
            text,
            stack,
        };
    }
    if let Some(text) = ctx.as_str(value) {
        return Thrown::Value(text);
    }
    let message = ctx.is_object(value).then(|| field(ctx, "message"));
    let message = message.flatten().filter(|it| !it.trim().is_empty());
    Thrown::Value(message.unwrap_or_else(|| {
        // The engine writes an object as its `stack`, but not one in a list.
        let list = ctx.new_array(1);
        ctx.array_push(list, value);
        let listed = ctx.format_val(list);
        let inner = listed.strip_prefix('[').and_then(|it| it.strip_suffix(']'));
        inner.unwrap_or(&listed).to_owned()
    }))
}

/// Why `value` can't be a `kind`, for the error that the script gets.
fn problem(ctx: &HostCtx<'_>, kind: &str, value: Val) -> Option<String> {
    let given = ctx.as_str(value);
    let shown = || match &given {
        Some(text) => format!("\"{}\"", text.chars().take(60).collect::<String>()),
        None => ctx.format_val(value),
    };
    let name = given.as_deref();
    match kind {
        "id" => match name.filter(|id| is_script_id(id)) {
            None => Some(format!(
                "{} can't be an ID. Use lowercase letters, digits, and hyphens.",
                shown()
            )),
            Some(id) => (!is_id_like(&ScriptId::user().full(id)))
                .then(|| format!("The ID {} is too long. Use at most 31 characters.", shown())),
        },
        "slot" => match name.and_then(contract::slot_use) {
            Some(SlotUse::Shape(_)) => None,
            Some(SlotUse::Closed(reason)) => {
                Some(format!("Scripts can't add to {}: {reason}", shown()))
            }
            None => Some(format!("There is no slot {}", shown())),
        },
        "position" => {
            let position = value.as_f64();
            let fits =
                position.is_some_and(|at| at.fract() == 0.0 && (0.0..=65535.0).contains(&at));
            (!fits).then(|| {
                format!(
                    "The position {} isn't a whole number from 0 to 65535",
                    shown()
                )
            })
        }
        "chord" => {
            let fits = name.is_some_and(|chord| chord.parse::<Chord>().is_ok());
            (!fits).then(|| format!("There is no key {}. Write it as mod+shift+u.", shown()))
        }
        "command" => {
            let call = match name.map(|id| read_call(id, None)).transpose() {
                Ok(call) => call,
                Err(refusal) => return Some(refusal),
            };
            let fits = call.is_some_and(|call| {
                is_id_like(&call.id.to_string()) && call.target.as_deref() != Some("")
            });
            (!fits).then(|| format!("{} isn't the ID of a command", shown()))
        }
        "icon" | "tone" | "color" | "style" | "role" => {
            let names = match kind {
                "icon" => contract::ICONS,
                "tone" => contract::TONES,
                "color" => contract::COLORS,
                "style" => contract::TEXT_STYLES,
                _ => contract::ROLES,
            };
            let fits = name.is_some_and(|name| names.contains(&name));
            (!fits).then(|| format!("There is no {kind} {}", shown()))
        }
        _ => {
            let view = name.and_then(View::from_name);
            let fits = matches!(view, Some(View::Overview | View::Projects));
            (!fits).then(|| format!("There is no data {}", shown()))
        }
    }
}

/// Writes 12500.5 as `12,500.5`.
fn with_separators(value: f64) -> String {
    let text = value.to_string();
    if !value.is_finite() {
        return text;
    }
    let (sign, digits) = text
        .strip_prefix('-')
        .map_or(("", text.as_str()), |d| ("-", d));
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    let mut written = format!("{sign}{}", group_digits(whole));
    if !fraction.is_empty() {
        written.push('.');
        written.push_str(fraction);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a separator in the wrong place, and one inside a fraction.
    #[test]
    fn numbers_have_a_separator_between_thousands() {
        for (value, expected) in [
            (0.0, "0"),
            (999.0, "999"),
            (1000.0, "1,000"),
            (-12_500.0, "-12,500"),
            (1_234_567.891_2, "1,234,567.8912"),
        ] {
            assert_eq!(with_separators(value), expected);
        }
    }
}
