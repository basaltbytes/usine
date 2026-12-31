//! The cards that scripts draw on Overview.
//!
//! The view draws a card, so that a press on one of its controls shows in the same frame. Only a
//! card that can show something else enters its script.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use rune::{El, Provided, col};
use rune_psychoscript::{Data, ErrorKind, ScriptError};

use super::api::Ages;
use super::draw::Basis;
use super::engine::Engine;
use super::faults::{Limit, Thrown, describe};
use super::register::AddedCard;
use super::{HostedScript, ScriptState};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::overview::{self, plugin_card};

/// The cards that a script has drawn, by their numbers.
#[derive(Default)]
pub(super) struct Cards {
    held: RefCell<BTreeMap<u64, Card>>,
    /// Whether the last draws changed what the rest of the window can show, such as an error.
    news: Cell<bool>,
}

struct Card {
    /// What its nodes show, also those that the script kept from earlier draws.
    basis: Basis,
    /// What only the last draw read.
    own: Basis,
    /// How often the script drew it.
    draws: i64,
    /// How often it did because the data was other data.
    data: i64,
    outcome: Outcome,
    /// Whether the user hides it.
    is_hidden: bool,
}

#[derive(Clone)]
enum Outcome {
    Drawn,
    Nothing,
    Failed(String),
}

impl Cards {
    /// Why one of the cards that the user has on the page doesn't show.
    pub fn problem(&self) -> Option<String> {
        let held = self.held.borrow();
        held.values()
            .filter(|card| !card.is_hidden)
            .find_map(|card| match &card.outcome {
                Outcome::Failed(problem) => Some(problem.clone()),
                Outcome::Drawn | Outcome::Nothing => None,
            })
    }
}

impl Engine {
    /// Draws a card again when it can show something else now, and otherwise returns what it showed.
    /// `None` leaves the card out, and an error says why the script can't draw it.
    fn card(
        &self,
        card: &AddedCard,
        key: &str,
        theme: &Provided<UsineTheme>,
    ) -> Option<Result<El, String>> {
        if self.shared().look.set(theme) {
            self.script.set_palette(self.shared().look.palette());
        }
        let is_stale = self.is_stale(card.number, theme);
        let (draws, data) = match self.cards.held.borrow().get(&card.number) {
            None => (1, 1),
            Some(held) if !is_stale => match &held.outcome {
                Outcome::Drawn => (held.draws, held.data),
                Outcome::Nothing => return None,
                Outcome::Failed(problem) => return Some(Err(problem.clone())),
            },
            Some(held) => {
                let is_other = self.has_other_data(held, card.number, theme);
                (held.draws + 1, held.data + i64::from(is_other))
            }
        };
        if is_stale && !self.shared().has_time() {
            // The next frame stops the script.
            self.wake();
            return Some(Err(stopped(Limit::Time)));
        }
        let version = (self.calls.draw.vm_id(), card.number, draws);
        let body = rune::memo::memo(format!("{key}-body"), version, || {
            // The memo replaces the key of what it holds, and a scroll names a list by its key.
            let drawn = self.draw(card, key, draws, data, theme);
            col().w_full().child(drawn)
        });
        let held = self.cards.held.borrow();
        match &held.get(&card.number)?.outcome {
            Outcome::Drawn => Some(Ok(body)),
            Outcome::Nothing => None,
            Outcome::Failed(problem) => Some(Err(problem.clone())),
        }
    }

    /// `key` differs from the keys of all other cards on the page.
    fn draw(
        &self,
        card: &AddedCard,
        key: &str,
        draws: i64,
        data: i64,
        theme: &Provided<UsineTheme>,
    ) -> El {
        let args = [
            Data::from(card.id.as_str()),
            Data::from(card.title.as_str()),
            // `host.js` counts from one, and a manifest has few cards.
            Data::Integer(i64::try_from(card.number).unwrap_or(i64::MAX)),
            Data::Integer(draws),
            Data::Integer(data),
        ];
        let shared = self.shared();
        shared.start_reading();
        let draw = &self.calls.draw;
        // A list without a key gets one from the name of the render, so each card has its own name.
        // `render_fn` keeps the nodes of a version, and each draw has to enter the script.
        let mut version = DefaultHasher::new();
        (draw.vm_id(), draws).hash(&mut version);
        let render = || {
            let dark = theme.kit.dark;
            self.script
                .render_fn::<AppState>(key, version.finish(), dark, draw, &args)
        };
        // The memo of its body keeps the items of a card from those of the others. A card that takes
        // the ID of another one has the same memo, and would show the items of that one.
        let render = || self.script.with_event_tag(card.number, render);
        let drawn = self.watched(|| shared.while_drawing(render));
        let reading = shared.end_reading();
        let thrown = shared.take_thrown();

        let drawn = match self.check() {
            Ok(()) => drawn.map_err(|error| self.problem(&error, thrown)),
            Err(limit) => Err(stopped(limit)),
        };
        let (body, outcome) = match drawn {
            Ok(Some(body)) => (body, Outcome::Drawn),
            Ok(None) => (rune::el(), Outcome::Nothing),
            Err(problem) => {
                tracing::warn!(card = %card.id, title = %card.title, %problem, "Card not drawn");
                self.cards.news.set(true);
                (rune::el(), Outcome::Failed(problem))
            }
        };
        if self.cards.news.get() || shared.has_news() || !shared.has_time() {
            self.wake();
        }
        let own = Basis::new(self.version(), theme.id(), reading, shared);
        let mut basis = own.clone();
        let mut held = self.cards.held.borrow_mut();
        match held.get(&card.number) {
            // Nodes that the script kept don't tell again what they read. Without a node, the card
            // follows only what this draw read.
            Some(earlier) if earlier.data == data && matches!(outcome, Outcome::Drawn) => {
                basis.include(&earlier.basis);
                shared.keep_rows(card.number);
            }
            _ => shared.forget_rows(card.number),
        }
        let now = Card {
            basis,
            own,
            draws,
            data,
            outcome,
            is_hidden: false,
        };
        held.insert(card.number, now);
        body
    }

    /// What the error card says. Without a value that the script threw, `error` is the engine's own.
    fn problem(&self, error: &ScriptError, thrown: Option<Thrown>) -> String {
        thrown.map_or_else(
            || describe(error, self.code()),
            |thrown| thrown.describe(self.code()),
        )
    }

    fn is_stale(&self, number: u64, theme: &Provided<UsineTheme>) -> bool {
        let held = self.cards.held.borrow();
        held.get(&number).is_none_or(|held| {
            held.basis
                .is_stale(self.version(), theme.id(), self.shared())
                || self.shared().has_old_rows(number)
        })
    }

    /// Whether a draw has to build every node again. After a draw without a node, nothing says any
    /// longer what the nodes before it read.
    fn has_other_data(&self, held: &Card, number: u64, theme: &Provided<UsineTheme>) -> bool {
        let shared = self.shared();
        !matches!(held.outcome, Outcome::Drawn)
            || held.basis.has_other_data(theme.id(), shared)
            || shared.has_old_rows(number)
    }

    /// Takes in what the last frame did after the draws. Returns whether something on screen can
    /// differ, and the errors that the rows of lists threw.
    pub(super) fn settle_cards(&self) -> (bool, Vec<String>) {
        let mut changed = self.cards.news.take();
        let mut thrown = Vec::new();
        let mut held = self.cards.held.borrow_mut();
        for (number, failure) in self.shared().take_row_failures() {
            let Some(card) = held.get_mut(&number) else {
                continue;
            };
            let error = ScriptError::new(ErrorKind::Runtime, failure.logged);
            card.outcome = Outcome::Failed(self.problem(&error, failure.thrown));
            // The card shows none of its nodes any longer. The list of the row can be one that the
            // script kept from an earlier draw, and then follows what that one read.
            let earlier = std::mem::replace(&mut card.basis, card.own.clone());
            card.basis.include(&earlier.only(&failure.origin));
            self.shared().forget_earlier_rows(number);
            thrown.push(error.message);
            changed = true;
        }
        (changed, thrown)
    }

    /// The ages that a card shows.
    pub(super) fn card_ages(&self, number: u64) -> Ages {
        let mut ages = self.shared().row_ages(number);
        if let Some(card) = self.cards.held.borrow().get(&number) {
            ages.extend(card.basis.ages.clone());
        }
        ages
    }
}

fn stopped(limit: Limit) -> String {
    format!("Stopped: {}", limit.words())
}

impl AppState {
    /// The card of a script on Overview, or `None` while it has nothing to show.
    pub(super) fn script_card(&self, id: &str, card: &AddedCard) -> Option<El> {
        let script = self.desktop_plugins.get(id)?;
        let key = sanitize_key_segment(&format!("plugin-card-{id}.{}", card.id));
        let theme = &self.theme;
        let shown = match &script.state {
            ScriptState::Off | ScriptState::Refused(_) => return None,
            ScriptState::Waiting(..) | ScriptState::Starting => {
                return Some(plugin_card::loading(&key, &card.title, theme));
            }
            ScriptState::Stopped(stop) => Err(stop.error.clone()),
            ScriptState::Running(running) => running.engine.card(card, &key, theme)?,
        };
        Some(match shown {
            Ok(body) => plugin_card::card(&key, &card.title, body, theme),
            Err(problem) => {
                let problem = script.names(&problem);
                plugin_card::error(&key, id, &card.title, problem, theme)
            }
        })
    }

    /// The cards of `id` on the page on screen.
    pub(super) fn cards_on_screen(&self, id: &str) -> Vec<AddedCard> {
        let mut cards = self.desktop_plugins.cards_of(id);
        cards.retain(|(_, full)| overview::shows_section(self, full));
        cards.into_iter().map(|(card, _)| card).collect()
    }

    /// Forgets the cards that `id` no longer has. Returns whether something on screen can differ.
    pub(super) fn check_cards(&mut self, id: &str) -> bool {
        let cards = self.desktop_plugins.cards_of(id).into_iter();
        let is_hidden: BTreeMap<u64, bool> = cards
            .map(|(card, full)| (card.number, !self.slots.overview.lists(&full)))
            .collect();
        let shown = self.cards_on_screen(id);
        let script = self.desktop_plugins.get(id);
        let Some(running) = script.and_then(HostedScript::running) else {
            return false;
        };
        let engine = &running.engine;
        let mut held = engine.cards.held.borrow_mut();
        // The window can still hold the nodes of a card that the user hides, so the next draw needs
        // another number than the last one.
        held.retain(|number, _| is_hidden.contains_key(number));
        for (number, card) in held.iter_mut() {
            card.is_hidden = is_hidden[number];
        }
        // The view has yet to draw the others, for a reason that has it built anyway.
        let drawn = |card: &&AddedCard| held.contains_key(&card.number);
        let drawn: Vec<&AddedCard> = shown.iter().filter(drawn).collect();
        drop(held);
        drawn
            .iter()
            .any(|card| engine.is_stale(card.number, &self.theme))
    }
}
