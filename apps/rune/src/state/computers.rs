//! Where the member's conversations can run, and what the app shows about this computer.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::path::PathBuf;

use chrono::{DateTime, Local, TimeZone};
use rune::TextEdit;
use usine_rune_core::api::types::{
    BrainSpec, ComputerView, ConversationView, HarnessReport, Place, PlaceChoice, TurnStateView,
};
use usine_rune_core::commands::{AppCommand, ComputerCommand, LinkState, ReadError, ThisComputer};
use usine_rune_core::conversations::ConversationTurn;
use usine_rune_core::conversations::computers::{
    BrainWish, PlaceDetail, Sentence, TurnAction, TurnNotice, brain_on, computer_detail,
    instance_detail, place_of, runnable_agents, turn_notice,
};

use super::{AppState, Composer, ConversationPanelView, Route};

/// The agents that this computer can run conversations with, in the order the app shows them.
pub(crate) const AGENTS: [&str; 2] = ["claude", "codex"];

/// The ID of a place, as menus and commands name it. A computer can have any ID, also `instance`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PlaceId {
    Instance,
    Computer(String),
}

impl PlaceId {
    /// Reads what [`PlaceId::to_string`] writes, such as `computer:laptop`.
    pub fn parse(id: &str) -> Option<Self> {
        match id.split_once(':') {
            None => (id == "instance").then_some(Self::Instance),
            Some((kind, computer)) => {
                (kind == "computer").then(|| Self::Computer(computer.to_owned()))
            }
        }
    }
}

impl fmt::Display for PlaceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Instance => f.write_str("instance"),
            Self::Computer(id) => write!(f, "computer:{id}"),
        }
    }
}

impl From<&PlaceChoice> for PlaceId {
    fn from(place: &PlaceChoice) -> Self {
        let computer = place.computer().map(str::to_owned);
        computer.map_or(Self::Instance, Self::Computer)
    }
}

/// One choice of a message's place, or of its agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PlaceControl {
    RunsOn,
    Agent,
    Model,
    Effort,
}

/// Where a [`PlaceControl`] shows: under a composer, or with the defaults in Settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ControlHost {
    Page,
    Panel,
    Settings,
}

/// What a row of an agent shows below itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentHelp {
    Install,
    Terminal,
}

/// A place that a message can run at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlaceOption {
    pub id: PlaceId,
    pub label: String,
    pub detail: PlaceDetail,
}

#[derive(Clone, Debug, Default)]
pub struct ComputersState {
    pub this: ThisComputer,
    /// The ID of the signed-in member, whose computers these are.
    member: Option<u64>,
    /// The member's computers, empty until the instance answered.
    pub listed: Vec<ComputerView>,
    /// Whether the instance is from before conversations could run on a computer.
    pub unsupported: bool,
    pub error: Option<String>,
    new_place: Option<PlaceChoice>,
    /// The places that the member chose for a conversation and that no message carried yet.
    places: HashMap<String, PlaceChoice>,
    pub menu: Option<(ControlHost, PlaceControl)>,
    /// The turns whose message is on its way again, or whose move to the instance is.
    pub acting_turns: HashSet<String>,
    pub turn_errors: HashMap<String, String>,
    pub help: Option<(String, AgentHelp)>,
    /// The computer whose removal waits for a confirmation.
    pub removing: Option<String>,
    pub name_input: TextEdit,
    pub path_inputs: BTreeMap<String, TextEdit>,
    /// Whether the app asks before it quits, because a conversation runs here.
    pub quit_asked: bool,
}

impl ComputersState {
    /// Forgets what belongs to the instance. This computer and its turns stay as they are.
    fn leave_instance(&mut self) {
        *self = Self {
            this: std::mem::take(&mut self.this),
            name_input: std::mem::take(&mut self.name_input),
            path_inputs: std::mem::take(&mut self.path_inputs),
            quit_asked: self.quit_asked,
            ..Self::default()
        };
    }

    pub fn report(&self, harness: &str) -> Option<&HarnessReport> {
        let mut reports = self.this.reports().iter();
        reports.find(|report| report.harness == harness)
    }

    /// Returns the path that `config.json` has for the binary of `harness`, or an empty text.
    fn saved_path(&self, harness: &str) -> String {
        let settings = self.this.harnesses.get(harness);
        let path = settings.and_then(|settings| settings.path.as_ref());
        path.map(|path| path.display().to_string())
            .unwrap_or_default()
    }

    /// Whether the name in Settings isn't the one that this computer has.
    pub(crate) fn has_new_name(&self) -> bool {
        let typed = self.name_input.text.trim();
        !typed.is_empty() && typed != self.this.name()
    }

    pub(crate) fn has_new_path(&self, harness: &str) -> bool {
        let typed = self.path_inputs.get(harness);
        typed.is_some_and(|typed| typed.text.trim() != self.saved_path(harness))
    }

    /// Shows the saved name and paths, except in a field that the member writes in.
    fn sync_inputs(&mut self) {
        if !self.name_input.focused && self.name_input.text != self.this.name() {
            self.name_input = TextEdit::new(self.this.name().to_owned());
        }
        for harness in AGENTS {
            let saved = self.saved_path(harness);
            let input = self.path_inputs.entry(harness.to_owned()).or_default();
            if !input.focused && input.text != saved {
                *input = TextEdit::new(saved);
            }
        }
    }

    /// Returns this computer as the instance lists it.
    fn registered(&self) -> Option<&ComputerView> {
        self.listed
            .iter()
            .find(|computer| computer.id == self.this.id)
    }

    /// Returns the member's defaults on this computer, as far as an agent here has them.
    pub(crate) fn defaults(&self) -> Option<BrainSpec> {
        let settings = &self.this.settings;
        let wish = BrainWish {
            harness: settings.agent.as_deref(),
            model: settings.model.as_deref(),
            effort: settings.effort,
        };
        brain_on(self.own_agents(), wish)
    }

    /// Whether the app doesn't know yet which agents run here. What the instance has from an earlier
    /// connection doesn't count, since the member can have signed in or out since.
    fn awaits_agents(&self) -> bool {
        let check = &self.this.check;
        check.reports.is_none() && check.error.is_none()
    }

    /// Whether the instance knows this computer, and so keeps a message for it. It learns the ID when
    /// the computer connects for the first time.
    fn is_known(&self) -> bool {
        self.this.link == LinkState::Connected || self.registered().is_some()
    }

    /// Returns the agents here: what the last check found, or else what the instance has.
    pub(crate) fn own_agents(&self) -> &[HarnessReport] {
        match (&self.this.check.reports, self.registered()) {
            (Some(reports), _) => reports,
            (None, Some(computer)) => &computer.harnesses,
            (None, None) => &[],
        }
    }
}

impl AppState {
    /// Whether the open connection is one that this computer can run conversations for.
    pub fn can_use_this_computer(&self) -> bool {
        self.computers.this.connection_id.is_some() && !self.computers.unsupported
    }

    /// Whether the app offers, once, to run the member's conversations here.
    pub fn offers_this_computer(&self) -> bool {
        let this = &self.computers.this;
        self.can_use_this_computer()
            && !this.settings.enabled
            && !this.settings.answered
            && this.is_signed_in()
    }

    /// Asks for the state of the agents here, which starts their CLIs the first time.
    pub(crate) fn check_agents(&self) {
        if self.can_use_this_computer() {
            self.send_computer(ComputerCommand::Check { again: false });
        }
    }

    pub(crate) fn send_computer(&self, command: ComputerCommand) {
        self.send(AppCommand::Computer(command));
    }

    pub(super) fn leave_computers(&mut self) {
        self.computers.leave_instance();
    }

    pub(crate) fn set_member(&mut self, member: Option<u64>) {
        self.computers.member = member;
    }

    pub(crate) fn on_this_computer_changed(&mut self, this: ThisComputer) {
        self.computers.this = this;
        self.computers.sync_inputs();
        let signed_in = |report: Option<&HarnessReport>| report.is_some_and(|r| r.signed_in);
        let computers = &self.computers;
        // A panel that explains how to install or sign in has nothing left to say then.
        let done = computers
            .help
            .as_ref()
            .is_some_and(|(harness, help)| match help {
                AgentHelp::Install => computers.report(harness).is_some_and(|r| r.found),
                AgentHelp::Terminal => signed_in(computers.report(harness)),
            });
        if done {
            self.computers.help = None;
        }
    }

    pub(crate) fn on_computers_loaded(&mut self, result: Result<Vec<ComputerView>, ReadError>) {
        let computers = &mut self.computers;
        computers.unsupported = matches!(result, Err(ReadError::NotFound));
        computers.error = None;
        match result {
            Ok(listed) => computers.listed = listed,
            Err(ReadError::NotFound) => computers.listed.clear(),
            // The list from the last read stays.
            Err(ReadError::Failed(error)) => computers.error = Some(error),
        }
        let listed = |id: &str| computers.listed.iter().any(|computer| computer.id == id);
        if computers.removing.as_deref().is_some_and(|id| !listed(id)) {
            computers.removing = None;
        }
    }

    pub(super) fn on_turn_action_finished(&mut self, turn_id: String, error: Option<String>) {
        self.computers.acting_turns.remove(&turn_id);
        match error {
            Some(error) => self.computers.turn_errors.insert(turn_id, error),
            None => self.computers.turn_errors.remove(&turn_id),
        };
    }

    /// Returns the member's computers, this one first. It counts before the instance lists it.
    fn member_computers(&self) -> Vec<ComputerView> {
        let computers = &self.computers;
        let mut all = Vec::new();
        if self.can_use_this_computer() {
            let this = &computers.this;
            let registered = computers.registered();
            let linked = registered.filter(|_| this.link == LinkState::Connected);
            all.push(match (linked, registered, &this.check.reports) {
                // The instance runs a turn by the report that it has.
                (Some(listed), ..) => ComputerView {
                    connected: true,
                    ..listed.clone()
                },
                (None, registered, reports) => ComputerView {
                    id: this.id.clone(),
                    name: this.name().to_owned(),
                    connected: false,
                    last_seen: String::new(),
                    available: false,
                    line: Sentence::NotConnected.text().to_owned(),
                    harnesses: reports
                        .as_ref()
                        .or(registered.map(|listed| &listed.harnesses))
                        .cloned()
                        .unwrap_or_default(),
                },
            });
        }
        let others = computers.listed.iter();
        let first = all.first().map(|computer| computer.id.clone());
        all.extend(
            others
                .filter(|computer| Some(&computer.id) != first.as_ref())
                .cloned(),
        );
        all
    }

    fn computer(&self, id: &str) -> Option<ComputerView> {
        let mut computers = self.member_computers().into_iter();
        computers.find(|computer| computer.id == id)
    }

    /// Returns the place of `chosen` when its member removed the computer, which a conversation can
    /// still have. The member reads the name that the computer had.
    fn removed_place(&self, composer: &Composer, chosen: &PlaceId) -> Option<PlaceOption> {
        let Composer::Reply(id) = composer else {
            return None;
        };
        let PlaceId::Computer(chosen) = chosen else {
            return None;
        };
        match &self.conversation(id)?.conversation.place {
            Place::Computer { computer, name, .. }
                if computer == chosen && self.computer(computer).is_none() =>
            {
                Some(PlaceOption {
                    id: PlaceId::Computer(computer.clone()),
                    label: name.clone(),
                    detail: PlaceDetail {
                        line: Sentence::NotConnected.text().to_owned(),
                        available: false,
                    },
                })
            }
            _ => None,
        }
    }

    fn instance_place(&self) -> PlaceDetail {
        instance_detail(self.conversation_status.as_ref())
    }

    /// Whether new conversations start on this computer: its switch is on, and its link can come.
    fn starts_here(&self) -> bool {
        let this = &self.computers.this;
        self.can_use_this_computer()
            && this.settings.enabled
            && !matches!(this.link, LinkState::Ended { .. })
    }

    /// Whether a new conversation waits until this computer connects to the instance for the first
    /// time. The instance refuses a message for a computer that it doesn't know.
    pub(crate) fn awaits_first_connection(&self) -> bool {
        let computers = &self.computers;
        self.starts_here()
            && !computers.awaits_agents()
            && !computers.is_known()
            && computers.defaults().is_some()
    }

    /// Returns where a new conversation starts: on this computer once the member turned that on,
    /// on the instance, or on a computer when only that can run it. Returns `None` while this
    /// computer can't take it yet but can soon, since the instance isn't what the member chose.
    pub(crate) fn default_place(&self) -> Option<PlaceChoice> {
        let computers = &self.computers;
        if self.starts_here() {
            if computers.awaits_agents() || self.awaits_first_connection() {
                return None;
            }
            if let Some(brain) = computers.defaults() {
                let computer = computers.this.id.clone();
                return Some(PlaceChoice::Computer { computer, brain });
            }
        }
        if self.instance_takes_messages() {
            return Some(PlaceChoice::Instance);
        }
        let place = |computer: ComputerView| {
            let brain = brain_on(&computer.harnesses, BrainWish::default())?;
            Some(PlaceChoice::Computer {
                computer: computer.id,
                brain,
            })
        };
        let mut available = self.member_computers().into_iter().filter(|c| c.available);
        Some(available.find_map(place).unwrap_or_default())
    }

    /// Returns where the conversation `view` runs this member's messages now.
    fn current_place(&self, view: &ConversationView) -> PlaceChoice {
        place_of(&view.conversation.place, self.computers.member)
    }

    /// Returns where the next message of `composer` runs: where the member chose, or else where the
    /// conversation is, also when that can't run it now. Only a new conversation has a default, and
    /// `None` while the app doesn't know it yet.
    pub fn place_for(&self, composer: &Composer) -> Option<PlaceChoice> {
        match composer {
            Composer::Reply(id) => {
                let chosen = self.computers.places.get(id).cloned();
                chosen.or_else(|| Some(self.current_place(self.conversation(id)?)))
            }
            Composer::New => {
                let chosen = self.computers.new_place.clone();
                chosen.or_else(|| self.default_place())
            }
            Composer::Steer(_) => self.default_place(),
        }
    }

    pub(crate) fn conversation(&self, id: &str) -> Option<&ConversationView> {
        let active = self.active_conversation.as_ref();
        active.filter(|active| active.conversation.id == id)
    }

    /// Whether the instance runs the member's messages, as far as the app knows. The server still
    /// decides about one that the member sends before the app read the supervisor's status.
    fn instance_takes_messages(&self) -> bool {
        self.conversation_status.is_none() || self.instance_place().available
    }

    /// Whether a message at `place` runs, now or once its computer connects.
    pub(crate) fn takes_messages(&self, place: &PlaceChoice) -> bool {
        place.computer().is_some() || self.instance_takes_messages()
    }

    /// Whether the next message of `composer` has a place that runs it.
    pub(crate) fn can_send_from(&self, composer: &Composer) -> bool {
        let place = self.place_for(composer);
        place.is_some_and(|place| self.takes_messages(&place))
    }

    /// Whether the member can write in `composer`: a place runs its message, or they can choose one,
    /// or the app still looks for its default.
    pub(crate) fn shows_composer(&self, composer: &Composer) -> bool {
        let Some(place) = self.place_for(composer) else {
            return true;
        };
        let mut places = self.places(composer).into_iter();
        self.takes_messages(&place) || places.any(|place| place.detail.available)
    }

    /// Returns whether a new conversation has a place, or gets one once this computer can take it.
    pub fn can_start_conversation(&self) -> bool {
        let place = self.default_place();
        place.is_none_or(|place| self.takes_messages(&place))
    }

    /// Returns the place that a new conversation tells the server. The server runs one without a
    /// place on the instance, also one from before places.
    pub(crate) fn place_to_start(&self) -> Option<PlaceChoice> {
        let place = self.place_for(&Composer::New);
        place.filter(|place| place.computer().is_some())
    }

    /// Returns the place of a conversation that starts beside a run or a task, without a choice.
    pub(crate) fn default_place_to_start(&self) -> Option<PlaceChoice> {
        let place = self.default_place();
        place.filter(|place| place.computer().is_some())
    }

    /// Returns the place that a reply tells the server, or `None` to stay where the conversation is.
    pub(crate) fn place_to_reply(&self, id: &str) -> Option<PlaceChoice> {
        let place = self.place_for(&Composer::Reply(id.to_owned()))?;
        let current = self.current_place(self.conversation(id)?);
        (current != place).then_some(place)
    }

    pub(super) fn forget_new_place(&mut self) {
        self.computers.new_place = None;
    }

    /// Forgets the choice for a conversation that runs there by now.
    pub(super) fn settle_place(&mut self, view: &ConversationView) {
        let id = &view.conversation.id;
        if self.computers.places.get(id) == Some(&self.current_place(view)) {
            self.computers.places.remove(id);
        }
    }

    /// Returns the composer of the conversation on screen.
    pub fn open_composer(&self) -> Option<Composer> {
        if self.conversation_panel.open {
            return match &self.conversation_panel.view {
                ConversationPanelView::Inbox => None,
                ConversationPanelView::New => Some(Composer::New),
                ConversationPanelView::Thread(id) => Some(Composer::Reply(id.clone())),
            };
        }
        if self.route != Route::Conversations {
            return None;
        }
        Some(match self.page_conversation() {
            Some(id) => Composer::Reply(id.to_owned()),
            None => Composer::New,
        })
    }

    /// Whether the member can choose where the messages of `composer` run.
    pub(crate) fn can_choose_place(&self, composer: &Composer) -> bool {
        let sending = match composer {
            Composer::Reply(id) => self.conversation_ui.posting_pending.contains_key(id),
            Composer::New | Composer::Steer(_) => self.conversation_ui.creating_pending.is_some(),
        };
        !sending && composer.can_post(self)
    }

    /// Returns the places of the **Runs on** control of `composer`, or none for a member with only
    /// the instance.
    pub fn places(&self, composer: &Composer) -> Vec<PlaceOption> {
        let chosen = self.place_for(composer);
        let removed = chosen
            .as_ref()
            .and_then(|chosen| self.removed_place(composer, &chosen.into()));
        let computers = self.member_computers();
        if computers.is_empty() && removed.is_none() {
            return Vec::new();
        }
        let instance = PlaceOption {
            id: PlaceId::Instance,
            label: Sentence::Instance.text().to_owned(),
            detail: self.instance_place(),
        };
        let this = &self.computers.this.id;
        let computers = computers.into_iter().map(|computer| {
            let here = self.can_use_this_computer() && computer.id == *this;
            let chosen = chosen.as_ref();
            let chosen = chosen.filter(|chosen| chosen.computer() == Some(&computer.id));
            let brain = chosen.and_then(PlaceChoice::brain);
            PlaceOption {
                detail: computer_detail(&computer, brain.map(|brain| brain.harness.as_str())),
                label: if here {
                    Sentence::ThisComputer.text().to_owned()
                } else {
                    computer.name
                },
                id: PlaceId::Computer(computer.id),
            }
        });
        std::iter::once(instance)
            .chain(computers)
            .chain(removed)
            .collect()
    }

    /// Returns the place that the **Runs on** control shows for `composer`: this computer while the
    /// message waits for it.
    pub(crate) fn shown_place(&self, composer: &Composer) -> PlaceId {
        self.place_for(composer).as_ref().map_or_else(
            || PlaceId::Computer(self.computers.this.id.clone()),
            PlaceId::from,
        )
    }

    /// Returns the agents that can run a message at `place`.
    pub(crate) fn agents_at(&self, place: &PlaceChoice) -> Vec<HarnessReport> {
        let computer = place.computer().and_then(|id| self.computer(id));
        let harnesses = computer.map(|computer| computer.harnesses);
        let harnesses = harnesses.unwrap_or_default();
        runnable_agents(&harnesses).cloned().collect()
    }

    fn choose_place(&mut self, composer: &Composer, place: PlaceChoice) {
        match composer {
            Composer::Reply(id) => {
                self.computers.places.insert(id.clone(), place);
            }
            Composer::New | Composer::Steer(_) => self.computers.new_place = Some(place),
        }
    }

    /// Runs the messages of the conversation on screen at `id`, if it can run them.
    pub fn run_on(&mut self, id: &PlaceId) -> bool {
        let Some(composer) = self.open_composer() else {
            return false;
        };
        let mut places = self.places(&composer).into_iter();
        if !places.any(|place| place.id == *id && place.detail.available) {
            return false;
        }
        let PlaceId::Computer(id) = id else {
            self.choose_place(&composer, PlaceChoice::Instance);
            return true;
        };
        let chosen = self.place_for(&composer).unwrap_or_default();
        if chosen.computer() == Some(id) {
            self.choose_place(&composer, chosen);
            return true;
        }
        let here = *id == self.computers.this.id;
        let brain = match chosen.brain() {
            None if here => self.computers.defaults(),
            _ => None,
        };
        let wish = brain.as_ref().or(chosen.brain());
        let Some(computer) = self.computer(id) else {
            return false;
        };
        let wish = wish.map(BrainWish::from).unwrap_or_default();
        let Some(brain) = brain_on(&computer.harnesses, wish) else {
            return false;
        };
        self.choose_place(
            &composer,
            PlaceChoice::Computer {
                computer: computer.id,
                brain,
            },
        );
        true
    }

    /// Changes the agent, model, or effort of the conversation on screen.
    pub fn change_brain(&mut self, change: impl FnOnce(&mut BrainSpec)) -> bool {
        let Some(composer) = self.open_composer() else {
            return false;
        };
        let Some(PlaceChoice::Computer { computer, brain }) = self.place_for(&composer) else {
            return false;
        };
        let mut wish = brain;
        change(&mut wish);
        let agents = self.computer(&computer).map(|computer| computer.harnesses);
        let Some(brain) = brain_on(&agents.unwrap_or_default(), BrainWish::from(&wish)) else {
            return false;
        };
        self.choose_place(&composer, PlaceChoice::Computer { computer, brain });
        true
    }

    /// Changes the agent, model, or effort that a new conversation starts with here.
    pub fn change_defaults(&mut self, change: impl FnOnce(&mut BrainSpec)) -> bool {
        let Some(mut wish) = self.computers.defaults() else {
            return false;
        };
        change(&mut wish);
        let Some(brain) = brain_on(self.computers.own_agents(), BrainWish::from(&wish)) else {
            return false;
        };
        self.send_computer(ComputerCommand::SetDefaults(brain));
        true
    }

    pub(crate) fn save_computer_name(&mut self) -> bool {
        if !self.computers.has_new_name() {
            // An emptied field shows the name again.
            let name = self.computers.this.name().to_owned();
            if self.computers.name_input.text != name {
                self.computers.name_input = TextEdit::new(name);
            }
            return false;
        }
        let name = self.computers.name_input.text.trim().to_owned();
        self.send_computer(ComputerCommand::SetName(name));
        true
    }

    pub(crate) fn save_agent_path(&mut self, harness: &str) -> bool {
        if !self.computers.has_new_path(harness) {
            return false;
        }
        let typed = self.computers.path_inputs.get(harness);
        let typed = typed.map(|typed| typed.text.trim().to_owned());
        self.send_computer(ComputerCommand::SetPath {
            harness: harness.to_owned(),
            path: typed.filter(|path| !path.is_empty()).map(PathBuf::from),
        });
        true
    }

    /// Returns what the member reads about a turn that waits for a computer or failed, and what
    /// they can do about it. Another member's turn they can only cancel, and a failed one runs
    /// again only while it is the last.
    pub(crate) fn turn_notice(
        &self,
        view: &ConversationView,
        turn: &ConversationTurn,
    ) -> Option<(TurnNotice, Vec<TurnAction>)> {
        let notice = turn_notice(&turn.place, &turn.state, &self.local_now())?;
        let own = self.server.member_login.as_deref() == Some(turn.member_login.as_str());
        let waits = matches!(turn.state, TurnStateView::Waiting { .. });
        let last = view
            .turns
            .last()
            .is_some_and(|last| last.id == turn.turn_id);
        let runs = own && (waits || last);
        let offered = |action: &TurnAction| match action {
            TurnAction::Cancel => true,
            TurnAction::TryAgain => runs,
            TurnAction::RunOnInstance => runs && self.instance_place().available,
        };
        let actions = if self.can_converse(view.conversation.project_scope()) {
            notice.actions.iter().copied().filter(offered).collect()
        } else {
            Vec::new()
        };
        Some((notice, actions))
    }

    pub(crate) fn local_now(&self) -> DateTime<Local> {
        let fixed = self
            .deterministic_now_ms
            .and_then(|now| Local.timestamp_millis_opt(now).single());
        fixed.unwrap_or_else(Local::now)
    }

    /// Returns the turns of the conversation on screen that offer `action`, latest first.
    pub(crate) fn turns_with(&self, action: TurnAction) -> Vec<String> {
        let Some(Composer::Reply(id)) = self.open_composer() else {
            return Vec::new();
        };
        let Some(view) = self.conversation(&id) else {
            return Vec::new();
        };
        let login = self.server.member_login.as_deref();
        let turns = usine_rune_core::conversations::build_conversation_timeline(
            view,
            &[],
            login,
            std::iter::empty(),
        );
        let offers = |turn: &ConversationTurn| {
            !self.computers.acting_turns.contains(&turn.turn_id)
                && !self.conversation_ui.canceling_turns.contains(&turn.turn_id)
                && self
                    .turn_notice(view, turn)
                    .is_some_and(|(_, actions)| actions.contains(&action))
        };
        let turns = turns.into_iter().rev().filter(offers);
        turns.map(|turn| turn.turn_id).collect()
    }

    /// Does what the member asked about a turn: moves or cancels a waiting one, or sends the
    /// message of a failed one again.
    pub(crate) fn act_on_turn(&mut self, turn_id: &str, action: TurnAction) -> bool {
        if !self.turns_with(action).iter().any(|id| id == turn_id) {
            return false;
        }
        let Some(view) = &self.active_conversation else {
            return false;
        };
        let conversation_id = view.conversation.id.clone();
        let Some(turn) = view.turns.iter().find(|turn| turn.id == turn_id) else {
            return false;
        };
        let turn_id = turn_id.to_owned();
        if action == TurnAction::Cancel {
            self.conversation_ui.cancel_errors.remove(&turn_id);
            self.conversation_ui.canceling_turns.insert(turn_id.clone());
            self.send(AppCommand::CancelConversationTurn {
                conversation_id,
                turn_id,
            });
            return true;
        }
        let command = if matches!(turn.parsed_state(), TurnStateView::Waiting { .. }) {
            AppCommand::MoveTurnToInstance {
                conversation_id,
                turn_id: turn_id.clone(),
            }
        } else {
            let mut messages = view.messages.iter();
            let Some(message) = messages.find(|message| message.sequence == turn.message) else {
                return false;
            };
            AppCommand::RunTurnAgain {
                conversation_id,
                turn_id: turn_id.clone(),
                body: message.body.clone(),
                format: message.format.clone(),
                place: match action {
                    TurnAction::TryAgain => Place::choice(&turn.place),
                    _ => PlaceChoice::Instance,
                },
            }
        };
        self.computers.turn_errors.remove(&turn_id);
        self.computers.acting_turns.insert(turn_id);
        self.send(command);
        true
    }

    /// Returns whether the app can quit now, or close its window, which quits it. It asks first while
    /// a conversation runs here.
    pub fn can_quit(&mut self) -> bool {
        self.computers.quit_asked = self.computers.this.open_turns > 0;
        !self.computers.quit_asked
    }
}
