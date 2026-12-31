//! What a run, or an entry that needs the operator, is about. The sidebar, Overview, and the menu
//! bar all name it in this way.

use std::fmt;

use usine_rune_core::api::types::{
    BoardItemLink, ItemRef, NeedView, RunningAttemptView, loop_short_name,
};

use crate::state::AppState;
use crate::state::preview::item_number;

#[derive(Clone, Debug)]
pub(crate) enum Subject {
    /// The issue that the work started from. Without one, the item that the work is on.
    Item(BoardItemLink),
    /// The item of a plugin's stream, such as a Sentry issue. It has no number.
    Source(ItemRef),
    /// No item is known, as for a scheduled run, so the loop names the work.
    Loop {
        /// The number in the key of an item that isn't loaded.
        number: Option<u64>,
        name: String,
    },
}

impl Subject {
    pub(crate) fn number(&self) -> Option<u64> {
        match self {
            Self::Item(item) => Some(item.number),
            Self::Source(_) => None,
            Self::Loop { number, .. } => *number,
        }
    }

    /// What names the work after its number.
    pub(crate) fn title(&self) -> &str {
        match self {
            Self::Item(item) => &item.title,
            Self::Source(item) => &item.label,
            Self::Loop { name, .. } => name,
        }
    }
}

impl fmt::Display for Subject {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(number) = self.number() {
            write!(f, "#{number} ")?;
        }
        f.write_str(self.title())
    }
}

impl AppState {
    pub(crate) fn running_subject(&self, entry: &RunningAttemptView) -> Subject {
        let run = &entry.run;
        self.subject(
            entry.item.clone(),
            entry.source.clone(),
            Some(&run.item_key),
            &run.loop_name,
        )
    }

    pub(crate) fn need_subject(&self, need: &NeedView) -> Subject {
        let run = need.run_id().and_then(|id| self.run_summary(id));
        let item_key = need
            .item_key()
            .or_else(|| run.map(|run| run.item_key.as_str()));
        let loop_name = need
            .loop_name()
            .or_else(|| run.map(|run| run.loop_name.as_str()));
        // An entry about a running attempt, such as one that waits for background work, doesn't have
        // the name, but the attempt does.
        let source = need.item_source().or_else(|| {
            let running = &self.desk.running;
            let entry = running
                .iter()
                .find(|entry| need.run_id() == Some(entry.run.id.as_str()))?;
            entry.source.clone()
        });
        let loop_name = loop_name.unwrap_or_default();
        self.subject(need.item_link(), source, item_key, loop_name)
    }

    fn subject(
        &self,
        item: Option<BoardItemLink>,
        source: Option<ItemRef>,
        item_key: Option<&str>,
        loop_name: &str,
    ) -> Subject {
        let key = item_key.or(item.as_ref().map(|item| item.item_key.as_str()));
        let origin = key.and_then(|key| self.origin_item(key));
        // While the window is hidden, only the runs and the entries are read again, so the title
        // that came with them is newer than the one in the navigation or on a board.
        let newer = item.filter(|item| origin.is_none_or(|known| known.item_key == item.item_key));
        if let Some(item) = newer.or_else(|| origin.cloned()) {
            return Subject::Item(item);
        }
        if let Some(item) = source {
            return Subject::Source(item);
        }
        Subject::Loop {
            number: item_key.and_then(item_number),
            name: loop_short_name(loop_name).to_owned(),
        }
    }

    fn origin_item(&self, item_key: &str) -> Option<&BoardItemLink> {
        let identity = self
            .overview
            .iter()
            .flat_map(|overview| overview.identities())
            .find(|identity| {
                identity.item_key == item_key
                    || identity.items.iter().any(|i| i.item_key == item_key)
            });
        if let Some(identity) = identity {
            return identity.origin_item();
        }
        self.ordered_projects()
            .into_iter()
            .flat_map(|project| &project.board.lanes)
            .flat_map(|lane| lane.items())
            .find(|card| {
                card.item_key == item_key || card.items.iter().any(|i| i.item_key == item_key)
            })
            .and_then(|card| card.origin_item())
    }
}
