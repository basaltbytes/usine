//! A configuration entity as a document: its content fills the middle of the page, and its
//! properties are in the inspector.

use rune::{El, ScrollSpec, col, el, row, text};
use rune_kit::{Button, ButtonVariant, CodeEditor, ControlSize, Kit, ScrollBar};

use super::draft::{self, DraftCheck};
use super::parts::{
    SaveAction, change_note_input, delete_confirmation, load_error_notice, problem_notices,
    revision_byline, save_action, save_progress,
};
use super::shell::{discard_entity_draft, source_language};
use super::{EntityEditorConfig, SAVE_SHORTCUT};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{choice_pills, loading_skeleton_row};
use crate::ui::palette::page::{self, PageButton};
use crate::ui::shell::inspector;

const IDENTITY_HEIGHT: f32 = 20.0;
/// The most that a header takes beside its path, with the shortcut in the Save button.
const HEADER_CONTROLS_WIDTH: f32 = 370.0;

/// What an entity's page adds to the frame that [`entity_document`] draws.
pub(crate) struct EntityDocument {
    pub config: EntityEditorConfig,
    /// Whether the open entity can be changed: see [`document_editable`].
    pub editable: bool,
    /// Names the view that `center` shows, beside "Source".
    pub view_label: &'static str,
    /// A header control that acts on `center`.
    pub control: Option<El>,
    pub notices: Vec<El>,
    /// `None` while the entity loads.
    pub center: Option<El>,
    /// Sections that edit the entity. The source replaces them while it is open.
    pub form: Vec<El>,
    pub sections: Vec<El>,
}

/// Whether the open entity is loaded and the signed-in user can replace it.
pub(crate) fn document_editable(state: &AppState, config: &EntityEditorConfig) -> bool {
    config.can_edit
        && state.entity_editor.entity.as_ref().is_some_and(|entity| {
            let replace = entity
                .can
                .as_ref()
                .map(|can| &can.replace_configuration_entity);
            page::permitted("Edit", replace)
        })
}

pub(crate) fn entity_document(
    state: &AppState,
    document: EntityDocument,
    on_save: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let EntityDocument {
        config,
        editable,
        view_label,
        control,
        notices,
        center,
        form,
        sections,
    } = document;
    let ed = &state.entity_editor;
    let safe_id = config.safe_id();
    let source = editable && ed.text_mode;
    let savable = editable && ed.dirty && !ed.confirm_delete;
    let save = savable.then(|| save_action(state, &config, on_save));

    let path = config.path();
    let file_name = path.rsplit(['/', '›']).next().unwrap_or(&path).trim();
    let (file_name_width, _) =
        rune::text::measure(&format!("…{file_name}"), &[], theme.mono_table(), None);
    // The file name is the last thing in the header to give up space.
    let shortcut = state.inspector.page_width() >= HEADER_CONTROLS_WIDTH + file_name_width;
    let mut trailing = Vec::new();
    trailing.extend(
        save.as_ref()
            .map(|save| save_button(state, &config, save, shortcut, theme)),
    );
    trailing.extend(control.filter(|_| !source));
    if editable && config.allow_text_toggle {
        trailing.push(view_switch(state, &config, view_label, theme));
    }

    let mut blocks = problem_notices(state, &config, editable, theme);
    blocks.extend(notices);
    let load_error = ed
        .load_error
        .as_deref()
        .filter(|_| config.can_edit && ed.entity.is_none());
    blocks.extend(load_error.map(|err| load_error_notice(&config, err, theme)));
    if source {
        blocks.push(source_editor(state, &config, theme));
    } else if let Some(center) = center {
        blocks.push(center);
    } else if load_error.is_none() {
        blocks.push(loading_skeleton_row(6, theme).key("loading-skeleton"));
    }

    // The change note and Discard stay in reach when the inspector is closed.
    let in_inspector = state.inspector.is_open();
    let mut kit = theme.kit.clone();
    if !in_inspector {
        // The page is the canvas, so the field takes the panel fill to stand out.
        kit.c.bg_base = theme.colors.panel;
    }
    let change = savable.then(|| change_footer(state, &config, &kit));
    let (page_footer, inspector_footer) = if in_inspector {
        (None, change)
    } else {
        (change, None)
    };
    let page = col()
        .key(format!("document-{safe_id}"))
        .child(header(state, &config, trailing, theme))
        .child(
            col()
                .key(format!("document-scroll-{safe_id}"))
                .w_full()
                .grow(1.0)
                .shrink()
                .min_h(0.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(
                    row().w_full().justify_center().child(
                        col()
                            .key("document-column")
                            .w_full()
                            .max_w(theme.layout.document_max_w)
                            .min_w(0.0)
                            .px(24.0)
                            .pt(20.0)
                            .pb(40.0)
                            .gap(theme.layout.page_gap)
                            .children(blocks),
                    ),
                )
                .scroll_bar_styled(theme.scroll_bar()),
        )
        .children(page_footer.map(|footer| {
            let footer = footer.max_w(theme.layout.document_max_w).px(24.0);
            inspector::footer_bar("document-footer", footer, theme)
        }));

    // The source and the form hold separate drafts, so only one of them takes edits at a time.
    let mut properties = if source { Vec::new() } else { form };
    properties.extend(sections);
    properties.extend(history_section(state, &config, theme));
    properties.extend(delete_section(state, &config, theme));
    let content = inspector::sections(
        &format!("inspector-scroll-{safe_id}"),
        properties,
        inspector_footer,
        theme,
    );

    let frame = inspector::beside(state, page, content, theme);
    match save.filter(|_| !ed.saving) {
        Some(save) => frame.on_key_preview(move |s: &mut AppState, event, tx| {
            let submits = SAVE_SHORTCUT.matches_tx(event, tx);
            if submits {
                save(s);
            }
            submits
        }),
        None => frame,
    }
}

fn header(
    state: &AppState,
    config: &EntityEditorConfig,
    trailing: Vec<El>,
    theme: &UsineTheme,
) -> El {
    let ed = &state.entity_editor;
    // An item that doesn't fit wraps to a line below the clip, so the last ones drop out whole.
    let mut lead = row()
        .key("document-identity")
        .h(IDENTITY_HEIGHT)
        .gap(8.0)
        .items_start()
        .flex_wrap()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .clip_soft(0.0)
        .child(identity_item(
            text(config.path())
                .key("document-path")
                .role("heading")
                .font(theme.mono_table())
                .color(theme.colors.text_secondary)
                .truncate_head(),
        ));
    if let Some(entity) = &ed.entity {
        lead = lead.child(identity_item(revision_pill(entity.number, theme)));
    }
    if ed.saving {
        lead = lead.child(identity_item(save_progress(state, config, theme)));
    } else if ed.dirty {
        lead = lead.child(identity_item(
            text("Unsaved changes")
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .single_line(),
        ));
    } else if let Some(revision) = ed
        .revisions
        .first()
        .filter(|_| config.history_route.is_some())
    {
        lead = lead.child(identity_item(revision_byline(
            state,
            revision,
            "Changed by ",
            format!("entity-changed-{}", config.safe_id()),
            theme,
        )));
    }

    row()
        .key("document-header")
        .w_full()
        .h(40.0)
        .shrink_by(0.0)
        .gap(10.0)
        .pl(24.0)
        .pr(10.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(lead)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .shrink_by(0.0)
                .children(trailing)
                .child(inspector::toggle_button(state, theme)),
        )
}

fn identity_item(item: El) -> El {
    row()
        .h(IDENTITY_HEIGHT)
        .center_y()
        .shrink()
        .min_w(0.0)
        .child(item)
}

fn revision_pill(number: u64, theme: &UsineTheme) -> El {
    let tone = theme.colors.accent;
    row()
        .h(IDENTITY_HEIGHT)
        .px(6.0)
        .center_y()
        .shrink_by(0.0)
        .radius(999.0)
        .fill(tone.alpha(0.14))
        .border(1.0, tone_border(tone))
        .child(
            text(format!("rev #{number}"))
                .font(theme.kit.ty.small_medium)
                .color(tone)
                .single_line(),
        )
}

fn save_button(
    state: &AppState,
    config: &EntityEditorConfig,
    save: &SaveAction,
    shortcut: bool,
    theme: &UsineTheme,
) -> El {
    let saving = state.entity_editor.saving;
    let save = save.clone();
    let mut button = Button::new(if saving { "Saving…" } else { "Save" })
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular);
    if shortcut {
        button = button.trailing(
            text("⌘↵")
                .font(theme.kit.ty.small)
                .color(theme.colors.ink_on_accent.alpha(0.6))
                .a11y_hidden(),
        );
    }
    button
        .page_action("Save changes", !saving, move |s| save(s))
        .build(&theme.kit)
        .key(format!("entity-save-{}", config.safe_id()))
}

fn view_switch(
    state: &AppState,
    config: &EntityEditorConfig,
    view_label: &str,
    theme: &UsineTheme,
) -> El {
    let ed = &state.entity_editor;
    let busy = ed.saving || matches!(ed.draft_check, DraftCheck::Switching(_));
    let (shown, other) = (("view", view_label), ("source", "Source"));
    let options = [shown, other].map(|(value, label)| (value.to_owned(), label.to_owned()));
    let selected = if ed.text_mode { other.0 } else { shown.0 };
    choice_pills(
        &format!("entity-view-{}", config.safe_id()),
        &options,
        selected,
        busy,
        |s: &mut AppState, value| {
            if (value == "source") != s.entity_editor.text_mode {
                draft::toggle(s);
            }
        },
        theme,
    )
    .label("View")
}

fn source_editor(state: &AppState, config: &EntityEditorConfig, theme: &UsineTheme) -> El {
    let ed = &state.entity_editor;
    CodeEditor::new(&ed.source_input)
        .plain()
        .language(source_language(&config.kind))
        .label("Configuration source")
        .style(theme.mono_table())
        .gutter_digits(1)
        .highlight_active_line(false)
        .wrap(true)
        .placeholder("Paste or edit configuration text…")
        .width(None)
        .rows(14)
        .read_only(ed.saving)
        .on_edit(|s: &mut AppState| &mut s.entity_editor.source_input)
        .on_change(|s: &mut AppState, _| s.entity_editor.changed())
        .build(&theme.kit)
        .key(format!("entity-source-textarea-{}", config.safe_id()))
}

fn history_section(
    state: &AppState,
    config: &EntityEditorConfig,
    theme: &UsineTheme,
) -> Option<El> {
    let route = config.history_route.clone()?;
    let safe_id = config.safe_id();
    let (kind, identifier) = (config.kind.clone(), config.identifier.clone());
    let rows = state
        .entity_editor
        .revisions
        .iter()
        .enumerate()
        .map(|(i, revision)| {
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    text(format!("rev #{}", revision.number))
                        .font(theme.tabular_sm())
                        .color(theme.colors.text_secondary)
                        .w(56.0)
                        .shrink_by(0.0),
                )
                .child(revision_byline(
                    state,
                    revision,
                    "",
                    format!("entity-revision-{safe_id}-{i}"),
                    theme,
                ))
        });
    let body = col().w_full().gap(8.0).children(rows).child(
        row().child(
            Button::new("View history")
                .icon(&icons::HISTORY)
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    s.open_entity_history(route.clone(), &kind, &identifier);
                })
                .build(&theme.kit)
                .key(format!("entity-view-history-{safe_id}")),
        ),
    );
    Some(inspector::section("History", None, body, theme))
}

fn delete_section(state: &AppState, config: &EntityEditorConfig, theme: &UsineTheme) -> Option<El> {
    let ed = &state.entity_editor;
    let entity = ed.entity.as_ref().filter(|_| config.can_delete)?;
    if ed.confirm_delete {
        return Some(inspector::untitled_section(delete_confirmation(
            state, config, theme,
        )));
    }
    let delete = entity
        .can
        .as_ref()
        .map(|can| &can.delete_configuration_entity);
    let enabled = !ed.saving && !ed.deleting && page::permitted("Delete", delete);
    let button = Button::new(format!("Delete {}", config.kind))
        .icon(&icons::TRASH)
        .variant(ButtonVariant::Danger)
        .control_size(ControlSize::Regular)
        .page_action("Delete", enabled, |s: &mut AppState| {
            s.entity_editor.confirm_delete = true;
            s.entity_editor.write_error = None;
            s.inspector.open();
        })
        .build(&theme.kit)
        .key(format!("entity-delete-arm-{}", config.safe_id()));
    Some(inspector::untitled_section(row().child(button)))
}

fn change_footer(state: &AppState, config: &EntityEditorConfig, kit: &Kit) -> El {
    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            el().grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(change_note_input(state, config, kit)),
        )
        .child(
            Button::new("Discard")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Regular)
                .disabled(state.entity_editor.saving)
                .on_press(|s: &mut AppState| discard_entity_draft(s, true))
                .build(kit)
                .key(format!("entity-discard-{}", config.safe_id())),
        )
}
