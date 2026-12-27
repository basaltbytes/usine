//! The menu of a run. **Cancel run** is in it, and asks before it cancels.

use rune::{El, LiveRegion, Tx, icon, text};
use rune_kit::{IconButton, IconButtonVariant, Menu, MenuItem, Placement};
use usine_rune_core::api::types::is_pr_kind;
use usine_rune_core::commands::RunActionKind;

use super::actions::{PlannedAction, planned_press};
use super::header::RunHeader;
use super::{RunTarget, short_prefix};
use crate::commands::{ids, page};
use crate::state::{AppState, CancelQuestion};
use crate::theme::{ThemedOverlay, icons};
use crate::ui::components::{MenuItemExt, MenuRow, menu_surface, open_external_url};

const CONFIRM: &str = "Confirm cancel";
const TRAILING_ICON: f32 = 14.0;

impl RunHeader<'_> {
    pub(super) fn menu(&self, actions: &[PlannedAction], busy: bool, overlays: &mut Vec<El>) -> El {
        let target = self.target;
        let theme = &self.state.theme;
        let prefix = target.key_prefix();
        let key = format!("{prefix}-actions-menu");
        let open = target.actions_more_open(self.state) && !busy;
        let button = IconButton::new(&icons::DOTS_THREE)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(target.action_size())
            .label("More actions")
            .help("More actions")
            .expanded(open)
            .disabled(busy)
            .on_press(move |s: &mut AppState| target.set_actions_more_open(s, true))
            .build(&theme.kit)
            .key(format!("{prefix}-actions-more"));
        let trigger = Menu::new(key.clone())
            .trigger(button)
            .open(open)
            .build_trigger(&theme.kit)
            .shrink_by(0.0);
        if !open {
            return trigger;
        }

        let mut menu = Menu::new(key)
            .label("More actions")
            .placement(Placement::BottomEnd)
            .gutter(4.0)
            .min_width(208.0)
            .open(true)
            .on_close(move |s: &mut AppState| target.set_actions_more_open(s, false));
        let cancels = actions.contains(&PlannedAction::Cancel);
        for action in actions.iter().filter(|a| **a != PlannedAction::Cancel) {
            menu = menu.item(self.action_item(action));
        }
        if let Some(issue) = self.item.as_ref().filter(|item| !is_pr_kind(&item.kind)) {
            let label = format!("Open #{} on GitHub", issue.number);
            menu = menu.custom(self.link_row("open-issue", label, &issue.url));
        }
        if let Some(pull) = &self.pull_request {
            let label = format!("Open pull request #{}", pull.number);
            menu = menu.custom(self.link_row("open-pull-request", label, &pull.url));
        }
        menu = menu.custom(self.copy_row());
        if cancels {
            menu = menu.separator().custom(self.cancel_row());
        }
        let start = overlays.len();
        menu.mount(theme, overlays);
        menu_surface(&mut overlays[start..], |surface| {
            surface.on_hover_change(move |s: &mut AppState, inside, tx: &mut Tx| {
                if inside || target.cancel_question(s).is_none() {
                    tx.live_only();
                } else {
                    target.set_cancel_question(s, None);
                }
            })
        });
        trigger
    }

    fn action_item(&self, action: &PlannedAction) -> MenuItem {
        let target = self.target;
        let chord = target.run_chord(self.state, action.command());
        let mut item = MenuItem::new(action.label())
            .key(format!(
                "{}-more-{}",
                target.key_prefix(),
                action.key_slug()
            ))
            .disabled(!page::runs(&action.command().into()))
            .chord(chord);
        if let Some(note) = self.note(action) {
            item = item.tip(note, chord);
        }
        item.on_select_tx(planned_press(action, &self.detail.run, target))
    }

    fn row(&self, slug: &str, label: impl Into<String>) -> MenuRow {
        MenuRow::new(
            format!("{}-more-{slug}", self.target.key_prefix()),
            label.into(),
        )
    }

    fn link_row(&self, slug: &str, label: String, url: &str) -> El {
        let theme = &self.state.theme;
        let (target, url) = (self.target, url.to_owned());
        let external = icon(&icons::EXTERNAL, TRAILING_ICON).color(theme.colors.text_muted);
        self.row(slug, label).trailing(external).build(
            theme,
            move |s: &mut AppState, tx: &mut Tx| {
                target.set_actions_more_open(s, false);
                open_external_url(s, &url, tx);
            },
        )
    }

    fn copy_row(&self) -> El {
        let theme = &self.state.theme;
        let id = self.detail.run.id.clone();
        let control = match self.target {
            RunTarget::Page => "run-page-more-copy-id",
            RunTarget::Drawer => "run-drawer-more-copy-id",
        };
        let (label, end) = if self.state.just_copied(control) {
            let check = icon(&icons::CHECK, TRAILING_ICON).color(theme.colors.run_succeeded);
            ("Copied", check)
        } else {
            let short = text(short_prefix(&id, 8))
                .font(theme.kit.ty.mono)
                .color(theme.row_detail_ink(true));
            ("Copy run ID", short)
        };
        self.row("copy-id", label).trailing(end).build(
            theme,
            move |s: &mut AppState, tx: &mut Tx| {
                s.copy_run_id(&id, control, tx);
            },
        )
    }

    /// The first press asks, in the place of the entry, and the second one cancels.
    fn cancel_row(&self) -> El {
        let theme = &self.state.theme;
        let target = self.target;
        let run_id = self.detail.run.id.clone();
        if target.cancel_question(self.state).is_none() {
            let allowed = page::runs(&ids::RUN_CANCEL.into());
            let ask = page::press(ids::RUN_CANCEL, move |s: &mut AppState, tx: &mut Tx| {
                target.ask_to_cancel(s, tx);
            });
            return self
                .row("cancel", PlannedAction::Cancel.label())
                .disabled(!allowed)
                .chord(target.run_chord(self.state, ids::RUN_CANCEL))
                .build(theme, ask);
        }
        self.row("cancel", CONFIRM)
            .danger()
            .build(theme, move |s: &mut AppState, tx: &mut Tx| {
                target.answer_cancel(s, &run_id, tx);
            })
    }
}

impl RunTarget {
    pub fn cancel_question(self, state: &AppState) -> Option<CancelQuestion> {
        match self {
            Self::Drawer => state.run_drawer.as_ref().and_then(|d| d.confirm_cancel),
            Self::Page => state.active_run.as_ref().and_then(|r| r.confirm_cancel),
        }
    }

    pub(super) fn set_cancel_question(
        self,
        state: &mut AppState,
        question: Option<CancelQuestion>,
    ) {
        match self {
            Self::Drawer => {
                if let Some(d) = state.run_drawer.as_mut() {
                    d.confirm_cancel = question;
                }
            }
            Self::Page => {
                if let Some(r) = state.active_run.as_mut() {
                    r.confirm_cancel = question;
                }
            }
        }
    }

    /// Opens the menu, if it isn't, at the question whether to cancel the run.
    pub(super) fn ask_to_cancel(self, state: &mut AppState, tx: &mut Tx) {
        if tx.key_repeat() {
            return;
        }
        if !self.actions_more_open(state) {
            // Enter answers only on an entry that shows that it has the keyboard.
            tx.focus_when_shown(format!("{}-more-cancel", self.key_prefix()), true);
        }
        self.set_actions_more_open(state, true);
        self.set_cancel_question(state, Some(CancelQuestion::now(tx)));
        tx.announce(CONFIRM, LiveRegion::Polite);
    }

    /// Cancels the run `run_id`, unless the press is a part of the one that asked.
    fn answer_cancel(self, state: &mut AppState, run_id: &str, tx: &Tx) {
        let asked = self.cancel_question(state);
        if !asked.is_some_and(|question| question.takes_answer(tx)) {
            return;
        }
        let shown = state
            .active_run
            .as_ref()
            .and_then(|run| run.detail.as_ref());
        if shown.is_some_and(|detail| detail.run.id == run_id && detail.run.can.cancel.allowed) {
            self.start_action(state, run_id, RunActionKind::Cancel, "Canceling…");
        }
    }
}
