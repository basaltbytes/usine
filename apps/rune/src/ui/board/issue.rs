//! Publish a GitHub issue from the current project's board.

use rune::{El, col, row, text};
use rune_kit::{
    Button, ButtonVariant, Dialog, Select, SelectAppearance, SelectOption, TextArea, TextInput,
};
use usine_rune_core::api::types::{CreateIssuePayload, FactoryOverview, ProjectView};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::conversations::requests::NO_ISSUE_LANE;

use crate::state::{AppState, IssueDraft, IssueMenu, IssuePhase};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::reveal_current_option;

pub(super) fn allowed(project: &ProjectView) -> bool {
    project.id.is_some()
        && project
            .can
            .as_ref()
            .is_some_and(|can| can.create_issue.allowed)
}

pub(super) fn new_issue_button(project: &ProjectView, theme: &UsineTheme) -> El {
    let id = project.project_id().into_owned();
    let repository = project.repositories.first().cloned().unwrap_or_default();
    Button::new("New issue")
        .icon(&icons::PLUS)
        .variant(ButtonVariant::Neutral)
        .disabled(repository.is_empty())
        .on_press(move |s: &mut AppState| {
            s.board_ui.issue = Some(IssueDraft {
                project: id.clone(),
                repository: repository.clone(),
                ..IssueDraft::default()
            });
        })
        .build(&theme.kit)
        .key("board-new-issue")
}

/// The draft whose dialog shows on the board of `project`.
pub(super) fn open_draft<'a>(state: &'a AppState, project: &ProjectView) -> Option<&'a IssueDraft> {
    let read_only = state
        .overview
        .as_ref()
        .is_some_and(FactoryOverview::is_needs_setup);
    let draft = state.board_ui.issue.as_ref()?;
    (!read_only && allowed(project) && Some(&draft.project) == project.id.as_ref()).then_some(draft)
}

pub(super) fn mount_dialog(
    state: &AppState,
    project: &ProjectView,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(draft) = open_draft(state, project) else {
        return;
    };
    let publishing = matches!(draft.phase, IssuePhase::Publishing);
    let repositories = project
        .repositories
        .iter()
        .map(|name| SelectOption::new(name, name))
        .collect();
    let mut writable = project.board.lanes.iter().filter(|lane| lane.is_writable());
    let lanes = std::iter::once(SelectOption::new("", NO_ISSUE_LANE))
        .chain(
            writable
                .clone()
                .map(|lane| SelectOption::new(lane.id(), lane.name())),
        )
        .collect();
    let valid = !draft.title.text.trim().is_empty()
        && project.repositories.contains(&draft.repository)
        && draft
            .to_lane
            .as_deref()
            .is_none_or(|id| writable.any(|lane| lane.id() == id));

    let mut menus = Vec::new();
    let mut select = |menu: IssueMenu, options: Vec<SelectOption>| {
        let (key, label, value) = match menu {
            IssueMenu::Repository => ("issue-repository", "Repository", draft.repository.as_str()),
            IssueMenu::Lane => (
                "issue-lane",
                "Lane",
                draft.to_lane.as_deref().unwrap_or_default(),
            ),
        };
        let field = Select::options(key, options)
            .appearance(SelectAppearance::Field)
            .fill()
            .match_trigger_width()
            .label(label)
            .current(Some(value))
            .disabled(publishing)
            .open(draft.menu == Some(menu))
            .on_toggle(move |s: &mut AppState| {
                if let Some(draft) = &mut s.board_ui.issue {
                    draft.menu = (draft.menu != Some(menu)).then_some(menu);
                }
            })
            .on_close(|s: &mut AppState| {
                if let Some(draft) = &mut s.board_ui.issue {
                    draft.menu = None;
                }
            })
            .on_choose(move |s: &mut AppState, value, _| {
                if let Some(draft) = &mut s.board_ui.issue {
                    match menu {
                        IssueMenu::Repository => draft.repository = value.to_owned(),
                        IssueMenu::Lane => {
                            draft.to_lane = (!value.is_empty()).then(|| value.to_owned())
                        }
                    }
                    draft.menu = None;
                }
            })
            .build(&theme.kit, &mut menus);
        reveal_current_option(&mut menus, key, value);
        field
    };
    let title = TextInput::new(&draft.title)
        .width(None)
        .label("Title")
        .autofocus()
        .read_only(publishing)
        .on_edit_opt(|s: &mut AppState| s.board_ui.issue.as_mut().map(|draft| &mut draft.title))
        .build(&theme.kit)
        .key("issue-title");
    let body = TextArea::new(&draft.body)
        .width(None)
        .label("Body")
        .rows(6)
        .read_only(publishing)
        .on_edit_opt(|s: &mut AppState| s.board_ui.issue.as_mut().map(|draft| &mut draft.body))
        .build(&theme.kit)
        .key("issue-body");
    let field = |name: &'static str, input: El| {
        col()
            .w_full()
            .gap(4.0)
            .child(
                text(name)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text_secondary),
            )
            .child(input)
    };
    let mut content = col().w_full().gap(12.0)
        .child(text("Publish with the instance’s GitHub identity. Choosing a lane applies its labels and can start matching loops.")
            .font(theme.kit.ty.small).color(theme.colors.text_muted).wrap())
        .child(field("Repository", select(IssueMenu::Repository, repositories)))
        .child(field("Title", title))
        .child(field("Body", body))
        .child(field("Lane", select(IssueMenu::Lane, lanes)));
    if let IssuePhase::Failed(message) = &draft.phase {
        content = content.child(
            text(message.clone())
                .role("alert")
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.run_failed))
                .wrap_anywhere(),
        );
    }

    let footer = row()
        .gap(8.0)
        .child(
            Button::new("Cancel")
                .variant(ButtonVariant::GhostMuted)
                .disabled(publishing)
                .on_press(close)
                .build(&theme.kit)
                .key("issue-cancel"),
        )
        .child(
            Button::new(if publishing {
                "Creating issue…"
            } else {
                "Create issue"
            })
            .variant(ButtonVariant::Contrast)
            .disabled(publishing || !valid)
            .on_press(publish)
            .build(&theme.kit)
            .key("issue-publish"),
        );
    Dialog::new("board-issue-dialog", "New issue")
        .open(true)
        .fit()
        .body_padded(true)
        .close_disabled(publishing)
        .on_close(close)
        .child(content)
        .footer(footer)
        .mount(theme, overlays);
    overlays.extend(menus);
}

fn close(state: &mut AppState) {
    if !matches!(
        state.board_ui.issue.as_ref().map(|d| &d.phase),
        Some(IssuePhase::Publishing)
    ) {
        state.board_ui.issue = None;
    }
}

fn publish(state: &mut AppState) {
    let Some(draft) = &mut state.board_ui.issue else {
        return;
    };
    if matches!(draft.phase, IssuePhase::Publishing) || draft.title.text.trim().is_empty() {
        return;
    }
    draft.phase = IssuePhase::Publishing;
    let cmd = AppCommand::CreateIssue {
        project: draft.project.clone(),
        draft: CreateIssuePayload {
            repository: draft.repository.clone(),
            title: draft.title.text.clone(),
            body: draft.body.text.clone(),
            to_lane: draft.to_lane.clone(),
        },
    };
    state.send(cmd);
}
