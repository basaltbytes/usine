//! Kanban Board UI state, optimistic lane moves, drag state, and folded lane pagination cache.

use std::collections::{HashMap, HashSet};

use super::{AppState, AskedFrom, Route};
use rune::{Live, TextEdit};
use usine_rune_core::api::types::{
    BoardLaneView, BoardTaskView, CreatedIssue, ProjectView, RunSummaryView, TaskView,
};
use usine_rune_core::commands::{AppCommand, ReadError};
use usine_rune_core::config::lane_fold_key;

/// Phase of an optimistic Board card lane move.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BoardMovePhase {
    Saving,
    Syncing,
}

/// Optimistic move tracked per project until GitHub poll observes the label write.
#[derive(Clone, Debug)]
pub struct TrackedBoardMove {
    pub item_key: String,
    pub to_lane: String,
    pub phase: BoardMovePhase,
    /// Where the row or the page that started the move had the card.
    pub from: CardPlace,
    /// The last place in each read that doesn't show the move.
    pub seen: CardPlaces,
    /// Where the last read of the task has the card. `None` if a row started the move.
    pub on_task_page: Option<CardPlace>,
    pub all_lane_labels: Vec<String>,
}

/// What places a card in a lane: its state, and those of its labels that belong to lanes. The names
/// of the labels are in lowercase, because GitHub and the server ignore their case.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CardPlace {
    state: String,
    lane_labels: Vec<String>,
}

impl CardPlace {
    pub fn new(state: &str, labels: &[String], all_lane_labels: &[String]) -> Self {
        let of_lanes: HashSet<String> = all_lane_labels.iter().map(|l| l.to_lowercase()).collect();
        let mut lane_labels: Vec<String> = labels.iter().map(|l| l.to_lowercase()).collect();
        lane_labels.retain(|label| of_lanes.contains(label));
        lane_labels.sort_unstable();
        Self {
            state: state.to_owned(),
            lane_labels,
        }
    }
}

/// Where each read of a project has a card. `None` if the read has no such card. The read of the
/// board leaves out the cards of a counted lane, and has no card before the board loads.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CardPlaces {
    pub board: Option<CardPlace>,
    pub full: Option<CardPlace>,
}

impl CardPlaces {
    /// Takes in where the reads have the card `now`, and returns whether one of them shows that it
    /// left `from`. A read that was behind and catches up with `from` shows no move yet, but any
    /// other place in it does from then on. A read that never had the card shows none either.
    fn show_move(&mut self, now: Self, from: &CardPlace) -> bool {
        let shows = |seen: &mut Option<CardPlace>, now: Option<CardPlace>| {
            if now.as_ref() == Some(from) {
                *seen = now;
                return false;
            }
            now != *seen
        };
        let board = shows(&mut self.board, now.board);
        let full = shows(&mut self.full, now.full);
        board || full
    }
}

/// Active pointer drag gesture on the Kanban Board.
#[derive(Clone, Debug)]
pub struct BoardDragState {
    pub project: String,
    pub item_key: String,
    pub source_lane_id: String,
    pub active: bool,
    pub over_lane_id: Option<String>,
    pub grab_offset: [f32; 2],
    pub card_width: f32,
    pub live_pos: Live<[f32; 2]>,
}

/// Cached lazy-loaded task run history for **Run history** in the menu of a task.
#[derive(Clone, Debug, Default)]
pub struct TaskRunHistoryCache {
    pub loading: bool,
    pub runs: Option<Vec<RunSummaryView>>,
    pub error: Option<String>,
}

/// Paginated items fetched for a folded history lane on the Kanban Board.
#[derive(Clone, Debug, Default)]
pub struct FoldedLaneState {
    pub items: Vec<BoardTaskView>,
    pub page: LanePage,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LanePage {
    #[default]
    Complete,
    Next(u64),
    Loading(u64),
    Retry(u64),
}

impl LanePage {
    // Change notices refresh offset zero independently of scrolling.
    pub(super) fn accepts(self, offset: u64) -> bool {
        match self {
            Self::Loading(requested) | Self::Retry(requested) => requested == offset,
            Self::Complete | Self::Next(_) => offset == 0,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub enum IssuePhase {
    #[default]
    Editing,
    Publishing,
    Failed(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IssueMenu {
    Repository,
    Lane,
}

#[derive(Clone, Debug, Default)]
pub struct IssueDraft {
    pub project: String,
    pub repository: String,
    pub title: TextEdit,
    pub body: TextEdit,
    pub to_lane: Option<String>,
    pub menu: Option<IssueMenu>,
    pub phase: IssuePhase,
}

impl AppState {
    pub(super) fn on_issue_created(
        &mut self,
        project: String,
        result: Result<CreatedIssue, String>,
    ) {
        let draft = self.board_ui.issue.as_mut().filter(|draft| {
            draft.project == project && matches!(draft.phase, IssuePhase::Publishing)
        });
        match result {
            Ok(issue) => {
                if draft.is_some() {
                    self.board_ui.issue = None;
                }
                self.push_toast(
                    format!("Created {}#{}", issue.repository, issue.number),
                    false,
                );
            }
            Err(error) => {
                if let Some(draft) = draft {
                    draft.phase = IssuePhase::Failed(error);
                } else {
                    self.push_toast(error, true);
                }
            }
        }
    }
}

/// UI state dedicated to the Kanban Board (`drag-and-drop`, optimistic moves, lane folds, menus).
#[derive(Clone, Debug, Default)]
pub struct BoardUiState {
    pub issue: Option<IssueDraft>,
    pub drag: Option<BoardDragState>,
    pub viewport_rect: Option<[f32; 4]>,
    pub lane_rects: HashMap<String, [f32; 4]>,
    pub moves: HashMap<String, Vec<TrackedBoardMove>>,
    pub move_errors: HashMap<String, String>,
    pub fold_overrides: HashMap<String, bool>,
    pub run_history: HashMap<(String, u64), TaskRunHistoryCache>,
    pub pending_run_actions: HashMap<String, String>,
    /// Where **Run again** was selected, by the run it repeats, until the server answers.
    pub run_again_from: HashMap<String, AskedFrom>,
    pub card_errors: HashMap<String, String>,
    pub cycle_blocked_items: HashSet<String>,
}

impl BoardUiState {
    pub fn clear_transient(&mut self) {
        self.issue = None;
        self.drag = None;
        self.viewport_rect = None;
        self.lane_rects.clear();
    }

    pub fn is_lane_folded(&self, project_id: &str, lane: &BoardLaneView) -> bool {
        if !lane.is_foldable() {
            return false;
        }
        let key = lane_fold_key(project_id, lane.id());
        self.fold_overrides
            .get(&key)
            .copied()
            .unwrap_or_else(|| lane.folds_by_default())
    }
}

impl AppState {
    pub fn load_lane_page(&mut self, project: &str, lane: &str, page: LanePage) -> bool {
        let (LanePage::Next(offset) | LanePage::Retry(offset)) = page else {
            return false;
        };
        let key = (project.to_owned(), lane.to_owned());
        let history = self
            .folded_lanes
            .entry(key.clone())
            .or_insert_with(|| FoldedLaneState {
                page: LanePage::Next(0),
                ..Default::default()
            });
        if history.page != page {
            return false;
        }
        history.page = LanePage::Loading(offset);
        self.send(AppCommand::LoadFoldedLane {
            project: key.0,
            lane: key.1,
            offset,
        });
        true
    }

    pub(super) fn on_lane_page_loaded(
        &mut self,
        project: String,
        lane: String,
        offset: u64,
        items: Vec<BoardTaskView>,
        next_offset: Option<u64>,
    ) {
        let entry = self
            .folded_lanes
            .entry((project.clone(), lane))
            .or_default();
        if offset == 0 {
            entry.items = items;
        } else if entry.page.accepts(offset) {
            for item in items {
                if let Some(slot) = entry.items.iter_mut().find(|e| e.item_key == item.item_key) {
                    *slot = item;
                } else {
                    entry.items.push(item);
                }
            }
        } else {
            return;
        }
        entry.page = match entry.page {
            LanePage::Loading(n) | LanePage::Retry(n) if offset == 0 && next_offset == Some(n) => {
                entry.page
            }
            _ => next_offset.map_or(LanePage::Complete, LanePage::Next),
        };
        self.settle_moves(&project);
    }

    /// Where the reads of `project` have the card of `item_key` now.
    pub(crate) fn card_places(
        &self,
        project: &str,
        item_key: &str,
        all_lane_labels: &[String],
    ) -> CardPlaces {
        let place = |card: &BoardTaskView| {
            (card.item_key == item_key)
                .then(|| CardPlace::new(&card.state, &card.labels, all_lane_labels))
        };
        let shown = |lane: &BoardLaneView| {
            let key = (project.to_owned(), lane.id().to_owned());
            let loaded = lane.total_items().and(self.folded_lanes.get(&key));
            let cards = loaded.map_or(lane.items(), |loaded| loaded.items.as_slice());
            cards.iter().find_map(place)
        };
        let board = self.projects.get(project);
        let full = self.projects_full.get(project);
        CardPlaces {
            board: board.and_then(|read| read.board.lanes.iter().find_map(shown)),
            full: full.and_then(|read| {
                let mut cards = read.board.lanes.iter().flat_map(BoardLaneView::items);
                cards.find_map(place)
            }),
        }
    }

    /// Forgets the saved moves of `project` that a read shows.
    pub(super) fn settle_moves(&mut self, project: &str) {
        let Some(mut moves) = self.board_ui.moves.remove(project) else {
            return;
        };
        moves.retain_mut(|mv| {
            let now = self.card_places(project, &mv.item_key, &mv.all_lane_labels);
            let left_on_page = mv.on_task_page.as_ref().is_some_and(|now| *now != mv.from);
            let moved = mv.seen.show_move(now, &mv.from) || left_on_page;
            mv.phase == BoardMovePhase::Saving || !moved
        });
        if !moves.is_empty() {
            self.board_ui.moves.insert(project.to_owned(), moves);
        }
    }

    /// Takes in where a new read of `task` has the cards that moved from its page, and forgets the
    /// saved moves that it shows.
    pub(super) fn settle_moves_of_task(&mut self, task: &TaskView) {
        let mut projects = Vec::new();
        for (project, moves) in &mut self.board_ui.moves {
            for mv in moves {
                let mut items = task.items.iter();
                let item = items.find(|item| item.item_key == mv.item_key);
                if let (Some(place), Some(item)) = (&mut mv.on_task_page, item) {
                    *place = CardPlace::new(&item.state, &item.labels, &mv.all_lane_labels);
                    projects.push(project.clone());
                }
            }
        }
        for project in projects {
            self.settle_moves(&project);
        }
    }

    pub(super) fn on_project_loaded(
        &mut self,
        project: ProjectView,
        full: bool,
        tx: &mut rune::Tx,
    ) {
        self.request_project_avatars(&project);
        let id = project.project_id().into_owned();
        self.set_project_error(&id, full, None);
        if full {
            self.projects_full.insert(id.clone(), project.clone());
            // Preserve paginated lane totals from an existing board projection.
            self.projects.entry(id.clone()).or_insert(project);
        } else {
            if self.projects.is_empty() || self.overview.is_none() {
                tx.instant();
            }
            self.projects.insert(id.clone(), project);
        }
        self.settle_moves(&id);
    }

    pub(super) fn on_project_failed(&mut self, project: &str, full: bool, error: ReadError) {
        let loaded = if full {
            self.projects_full.contains_key(project)
        } else {
            self.refresh.board_updated.contains_key(project)
        };
        if !loaded {
            self.set_project_error(project, full, Some(&error));
        }
    }

    /// Changes the error on every page that shows this read of `project`.
    fn set_project_error(&mut self, project: &str, full: bool, error: Option<&ReadError>) {
        if self.route.shows_project_read(project, full) {
            self.project_error = error.cloned();
        }
        let tabs: Vec<_> = self.workspace.parked_pages().collect();
        for (id, route) in tabs {
            if route.shows_project_read(project, full)
                && let Some(reads) = self.workspace.reads_of(id)
            {
                reads.project_error = error.cloned();
            }
        }
    }
}

impl Route {
    pub(super) fn shows_project_read(&self, id: &str, full: bool) -> bool {
        match self {
            Self::Board { project } => !full && project == id,
            Self::Tasks { project } => full && project == id,
            _ => false,
        }
    }
}
