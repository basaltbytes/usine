//! The requests that `init.js` sends with `http.fetch`: which of them wait, and which are in
//! progress.
//!
//! The runtime sends a request and follows its redirects. What the script waits for belongs to
//! [`Running`](super::engine::Running), so it goes with the version that asked. The count of a
//! minute and the places in progress belong to the script, and a reload doesn't reset them.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::rc::Rc;
use std::sync::Arc;

use rune::Tx;
use rune_psychoscript::{Completer, Data, Host, HostCtx, JsResult, LogLevel, Val};
use tracing::warn;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::plugins::{
    GivenBody, GivenRequest, HttpError, PluginRequest, PluginResponse, ScriptId,
};

use super::ScriptState;
use super::api::Shared;
use super::engine::Engine;
use super::log::ScriptLog;
use crate::state::AppState;

/// How many requests of a script are in progress at the same time.
const MAX_IN_PROGRESS: usize = 4;
/// How many requests a script sends in [`MINUTE_SECS`]. As many wait at the most, and a script can
/// ask for as many between two turns of the host.
const MAX_IN_A_MINUTE: usize = 60;
const MINUTE_SECS: f64 = 60.0;

/// Answers a request in place of the runtime.
pub(crate) type Answers = fn(&PluginRequest) -> Result<PluginResponse, HttpError>;

/// A request that hasn't gone out.
struct Waiting {
    request: PluginRequest,
    done: Completer,
}

/// What a script asked for since the host last looked.
pub(super) struct Asked {
    script: ScriptId,
    log: Rc<RefCell<ScriptLog>>,
    requests: RefCell<Vec<Waiting>>,
    /// Whether the script asked for more than [`MAX_IN_A_MINUTE`] in one go.
    too_much: Cell<bool>,
}

impl Asked {
    pub fn new(script: ScriptId, log: Rc<RefCell<ScriptLog>>) -> Self {
        Self {
            script,
            log,
            requests: RefCell::default(),
            too_much: Cell::default(),
        }
    }

    fn ask(&self, request: PluginRequest, done: Completer) {
        let mut requests = self.requests.borrow_mut();
        if requests.len() < MAX_IN_A_MINUTE {
            return requests.push(Waiting { request, done });
        }
        self.too_much.set(true);
        done.complete(answer(Err(HttpError::too_many_requests(MAX_IN_A_MINUTE))));
    }

    /// Refuses a request at once. A script can ask for any number of these in a loop, and only the
    /// log limits what they leave behind.
    fn refuse(&self, error: HttpError, done: Completer) {
        let is_new = self.log.borrow_mut().push(LogLevel::Warn, &error.message);
        if is_new {
            let (plugin, reason) = (self.script.as_str(), &error.message);
            warn!(%plugin, reason, "Refused what a script asked for");
        }
        done.complete(answer(Err(error)));
    }
}

/// What a version of a script waits for.
#[derive(Default)]
pub(super) struct Fetches {
    waiting: VecDeque<Waiting>,
    sent: Vec<Sent>,
}

/// A request that went out.
struct Sent {
    request: u64,
    done: Completer,
    /// Tells the runtime that somebody waits for the answer.
    _wanted: Arc<()>,
}

/// What a script used of its limits, whichever of its versions did.
#[derive(Default)]
pub(super) struct Usage {
    in_progress: Vec<Place>,
    /// When the script asked for its requests of the last minute.
    asked: Vec<f64>,
}

/// One of the [`MAX_IN_PROGRESS`] places.
struct Place {
    request: u64,
    /// Whether the answer waits for the script to read it.
    ///
    /// RUNE-PIN: the engine's `CompletionLimits` count bytes and not texts. The place is free only
    /// once the script has its answer, so at most four of them, of 2 MiB each, are in memory.
    answered: bool,
}

impl Usage {
    /// Counts a request at `now`, unless the minute has too many.
    fn count(&mut self, now: f64) -> bool {
        self.asked.retain(|at| now - at < MINUTE_SECS);
        let fits = self.asked.len() < MAX_IN_A_MINUTE;
        if fits {
            self.asked.push(now);
        }
        fits
    }

    /// Whether an answer waits for its script.
    pub fn has_answers(&self) -> bool {
        self.in_progress.iter().any(|place| place.answered)
    }

    /// Frees the places of the answers that the script has read.
    pub fn free_answered(&mut self) {
        self.in_progress.retain(|place| !place.answered);
    }
}

/// Makes the function of the host behind `http.fetch`. Its promise resolves to the response, or to
/// the code and the message of an error, because a [`Completer`] rejects only with a text.
pub(super) fn function(host: &mut Host<'_>, shared: &Rc<Shared>, is_users: bool) -> JsResult<Val> {
    let shared = Rc::clone(shared);
    host.async_function("fetch", move |ctx, args, done| {
        let request = if is_users {
            PluginRequest::new(given(ctx, &args))
        } else {
            Err(HttpError::not_allowed())
        };
        match request {
            Ok(request) => shared.fetches.ask(request, done),
            Err(error) => shared.fetches.refuse(error, done),
        }
        Ok(())
    })
}

/// Reads the address, the method, the list of the names and values of the headers in turn, and the
/// body.
fn given(ctx: &HostCtx<'_>, args: &[Val]) -> GivenRequest {
    let argument = |at: usize| args.get(at).copied().unwrap_or(Val::UNDEFINED);
    let body = argument(3);
    let headers = ctx.array_len(argument(2)).map(|count| {
        let text = |at| {
            let item = ctx.array_get(argument(2), at);
            item.and_then(|item| ctx.as_str(item))
        };
        let names = (0..count).step_by(2);
        names
            .map(|at| (text(at).unwrap_or_default(), text(at + 1)))
            .collect()
    });
    GivenRequest {
        url: ctx.as_str(argument(0)),
        method: ctx.as_str(argument(1)),
        headers,
        body: match ctx.as_str(body) {
            Some(text) => GivenBody::Text(text),
            None if body.is_nullish() => GivenBody::Nothing,
            None => GivenBody::Other,
        },
    }
}

/// What the promise of `host.fetch` resolves to.
fn answer(result: Result<PluginResponse, HttpError>) -> Data {
    let fields = match result {
        Ok(response) => {
            let headers = response.headers.into_iter();
            let headers = headers.map(|(name, value)| (name, Data::String(value)));
            vec![
                ("status", Data::Integer(response.status.into())),
                ("headers", Data::Map(headers.collect())),
                ("text", Data::String(response.text)),
            ]
        }
        Err(error) => vec![
            ("code", Data::from(error.code.name())),
            ("message", Data::String(error.message)),
        ],
    };
    let fields = fields.into_iter();
    Data::Map(
        fields
            .map(|(name, value)| (name.to_owned(), value))
            .collect(),
    )
}

impl AppState {
    /// Takes the requests that the script `id` asked for since the last time, and sends those that
    /// have a place.
    pub(super) fn take_fetches(&mut self, id: &str, engine: &Engine, tx: &mut Tx) {
        let asked = &engine.shared().fetches;
        let (requests, mut too_much) = (asked.requests.take(), asked.too_much.take());
        if requests.is_empty() && !too_much {
            return;
        }
        let Some(script) = self.desktop_plugins.get_mut(id) else {
            return;
        };
        let ScriptState::Running(running) = &mut script.state else {
            return;
        };
        let waiting = &mut running.fetches.waiting;
        for asked in requests {
            if waiting.len() < MAX_IN_A_MINUTE && script.fetched.count(tx.clock()) {
                waiting.push_back(asked);
                continue;
            }
            too_much = true;
            let error = HttpError::too_many_requests(MAX_IN_A_MINUTE);
            asked.done.complete(answer(Err(error)));
        }
        if too_much && !std::mem::replace(&mut script.spent.fetched_too_much, true) {
            let error = HttpError::too_many_requests(MAX_IN_A_MINUTE);
            self.note_refusal(id, &error.message);
        }
        self.send_fetches(id);
    }

    /// Sends the requests of the script `id` that wait, as long as there is a place. None goes out
    /// while the window isn't drawn.
    pub(super) fn send_fetches(&mut self, id: &str) {
        while self.draws_window() {
            let host = &mut self.desktop_plugins;
            let (number, answers) = (host.last_fetch + 1, host.answers);
            let Some(script) = host.get_mut(id) else {
                return;
            };
            let ScriptState::Running(running) = &mut script.state else {
                return;
            };
            if script.fetched.in_progress.len() >= MAX_IN_PROGRESS {
                return;
            }
            let Some(Waiting { request, done }) = running.fetches.waiting.pop_front() else {
                return;
            };
            let holds = Arc::new(());
            let wanted = Arc::downgrade(&holds);
            running.fetches.sent.push(Sent {
                request: number,
                done,
                _wanted: holds,
            });
            script.fetched.in_progress.push(Place {
                request: number,
                answered: false,
            });
            host.last_fetch = number;
            match answers {
                Some(answers) => self.finish_fetch(id, number, answers(&request)),
                None => self.send(AppCommand::PluginFetch {
                    plugin: id.to_owned(),
                    request: number,
                    what: Box::new(request),
                    wanted,
                }),
            }
        }
    }

    /// Gives the script `id` the answer to its request `request`. When another version of it asked,
    /// or the script stopped since, this only frees the place.
    pub(crate) fn finish_fetch(
        &mut self,
        id: &str,
        request: u64,
        result: Result<PluginResponse, HttpError>,
    ) {
        let Some(script) = self.desktop_plugins.get_mut(id) else {
            return;
        };
        let sent = match &mut script.state {
            ScriptState::Running(running) => {
                let sent = &mut running.fetches.sent;
                let place = sent.iter().position(|sent| sent.request == request);
                place.map(|at| sent.swap_remove(at))
            }
            _ => None,
        };
        let places = &mut script.fetched.in_progress;
        let Some(sent) = sent else {
            places.retain(|place| place.request != request);
            return self.send_fetches(id);
        };
        for place in places.iter_mut().filter(|place| place.request == request) {
            place.answered = true;
        }
        if let Err(error) = &result {
            // The runtime has written it to the log of the app.
            script.note(LogLevel::Warn, &error.message);
        }
        sent.done.complete(answer(result));
    }
}
