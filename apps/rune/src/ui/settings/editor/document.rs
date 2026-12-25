//! A configuration entity as a document: its content fills the middle of the page, and its
//! properties are in the inspector.

use rune::{Chord, El, ScrollSpec, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, CodeEditor, ControlSize, Kit, ScrollBar};

use super::EntityEditorConfig;
use super::draft::{self, DraftCheck};
use super::parts::{
    SaveAction, change_note_input, delete_confirmation, load_error_notice, problem_notices,
    revision_byline, save_action, save_progress,
};
use super::shell::{discard_edits, source_language};
use crate::commands::page::{self, PageButton, Takes};
use crate::commands::{OpensPage, before_fields, ids};
use crate::slots::{Entry, InspectorSection, Slot};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::code_lines::syntax_theme;
use crate::ui::components::{
    choice_pills, keep_scroll, keycaps_on_accent, keycaps_width, loading_skeleton_row, tone_pill,
};
use crate::ui::shell::inspector;

const IDENTITY_HEIGHT: f32 = 20.0;
/// The most that a header takes beside its path and the shortcut in its Save button.
const HEADER_CONTROLS_WIDTH: f32 = 350.0;

/// What an entity's page adds to the frame that [`entity_document`] draws.
pub(crate) struct EntityDocument<'a> {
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
    pub inspector: &'a Slot<Vec<InspectorSection>>,
}

/// Whether the open entity is loaded and the signed-in user can replace it.
pub(crate) fn document_editable(state: &AppState, config: &EntityEditorConfig) -> bool {
    config.can_edit
        && state
            .editor(config.slot)
            .entity
            .as_ref()
            .is_some_and(|entity| {
                let replace = entity
                    .can
                    .as_ref()
                    .map(|can| &can.replace_configuration_entity);
                page::permitted(ids::EDITOR_EDIT, "Edit", replace)
            })
}

/// Like [`document_editable`], without supplying the page's Edit command.
pub(crate) fn can_replace_open(state: &AppState, config: &EntityEditorConfig) -> bool {
    config.can_edit
        && state
            .editor(config.slot)
            .entity
            .as_ref()
            .is_some_and(|entity| {
                let can = entity.can.as_ref();
                can.is_none_or(|can| can.replace_configuration_entity.allowed)
            })
}

/// Whether the page shows the entity's source. The source and the form hold separate drafts, so
/// the inspector then leaves the form out.
pub(crate) fn shows_source(state: &AppState, config: &EntityEditorConfig) -> bool {
    state.editor(config.slot).text_mode && can_replace_open(state, config)
}

/// The inspector entries that the pages of every entity share. `open` describes the entity of
/// the page on screen.
pub(crate) fn entity_entries(
    open: fn(&AppState) -> Option<EntityEditorConfig>,
) -> [Entry<Vec<InspectorSection>>; 2] {
    let entry = move |id, build: fn(&AppState, &EntityEditorConfig) -> InspectorSection| {
        Entry::new(id, move |state: &AppState| {
            let config = open(state);
            config.iter().map(|config| build(state, config)).collect()
        })
    };
    [
        entry("history", history_section)
            .at(90)
            .visible(move |s| open(s).is_some_and(|config| config.history_route.is_some())),
        entry("delete", delete_section).at(100).visible(move |s| {
            open(s)
                .is_some_and(|config| config.can_delete && s.editor(config.slot).entity.is_some())
        }),
    ]
}

pub(crate) fn entity_document(
    state: &AppState,
    document: EntityDocument<'_>,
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
        inspector: entries,
    } = document;
    let ed = state.editor(config.slot);
    let safe_id = config.safe_id();
    let source = editable && ed.text_mode;
    let savable = editable && ed.dirty && !ed.confirm_delete;
    let save = savable.then(|| save_action(state, &config, on_save));

    let path = config.path();
    let file_name = path.rsplit(['/', '›']).next().unwrap_or(&path).trim();
    let (file_name_width, _) =
        rune::text::measure(&format!("…{file_name}"), &[], theme.mono_table(), None);
    // The file name is the last thing in the header to give up space.
    let shortcut = state.chord(ids::EDITOR_SAVE).filter(|chord| {
        state.inspector.page_width()
            >= HEADER_CONTROLS_WIDTH + keycaps_width(*chord, theme) + file_name_width
    });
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
    let scroll_key = format!("document-scroll-{safe_id}");
    let page = col()
        .key(format!("document-{safe_id}"))
        .child(header(state, &config, trailing, theme))
        .child(
            keep_scroll(
                col()
                    .key(scroll_key.clone())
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
                    ),
                &scroll_key,
                state,
            )
            .scroll_bar_styled(theme.scroll_bar()),
        )
        .children(page_footer.map(|footer| {
            let footer = footer.max_w(theme.layout.document_max_w).px(24.0);
            inspector::footer_bar("document-footer", footer, theme)
        }));

    let content = inspector::sections(
        &format!("inspector-scroll-{safe_id}"),
        entries.contents(state).flat_map(|(_, sections)| sections),
        inspector_footer,
        state,
        theme,
    );

    let frame = inspector::beside(state, page, content, theme);
    if savable && !ed.saving {
        before_fields(frame, [ids::EDITOR_SAVE])
    } else {
        frame
    }
}

fn header(
    state: &AppState,
    config: &EntityEditorConfig,
    trailing: Vec<El>,
    theme: &UsineTheme,
) -> El {
    let ed = state.editor(config.slot);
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
        lead = lead.child(identity_item(tone_pill(
            &format!("rev #{}", entity.number),
            theme.colors.accent,
            theme,
        )));
    }
    if ed.saving {
        lead = lead.child(identity_item(save_progress(state, config, theme)));
    } else if ed.dirty {
        lead = lead.child(identity_item(
            text("Unsaved changes")
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .nowrap(),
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

fn save_button(
    state: &AppState,
    config: &EntityEditorConfig,
    save: &SaveAction,
    shortcut: Option<Chord>,
    theme: &UsineTheme,
) -> El {
    let saving = state.editor(config.slot).saving;
    let save = save.clone();
    let mut button = Button::new(if saving { "Saving…" } else { "Save" })
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular);
    if let Some(chord) = shortcut {
        button = button.trailing(keycaps_on_accent(chord, theme));
    }
    let button = button
        .page_action(
            ids::EDITOR_SAVE,
            "Save changes",
            Takes::unless(saving, true),
            move |s| save(s),
        )
        .build(&theme.kit)
        .key(format!("entity-save-{}", config.safe_id()));
    match state.chord(ids::EDITOR_SAVE) {
        Some(chord) => button.shortcut_hint(chord.label()),
        None => button,
    }
}

fn view_switch(
    state: &AppState,
    config: &EntityEditorConfig,
    view_label: &str,
    theme: &UsineTheme,
) -> El {
    let slot = config.slot;
    let ed = state.editor(slot);
    let busy = ed.is_writing() || matches!(ed.draft_check, DraftCheck::Switching(_));
    let (shown, other) = (("view", view_label), ("source", "Source"));
    let options = [shown, other].map(|(value, label)| (value.to_owned(), label.to_owned()));
    let selected = if ed.text_mode { other.0 } else { shown.0 };
    choice_pills(
        &format!("entity-view-{}", config.safe_id()),
        &options,
        selected,
        busy,
        move |s: &mut AppState, value| {
            if (value == "source") != s.editor(slot).text_mode {
                draft::toggle(s, slot);
            }
        },
        theme,
    )
    .label("View")
}

fn source_editor(state: &AppState, config: &EntityEditorConfig, theme: &UsineTheme) -> El {
    let slot = config.slot;
    let ed = state.editor(slot);
    CodeEditor::new(&ed.source_input)
        .plain()
        .language(source_language(&config.kind))
        .label("Configuration source")
        .style(theme.mono_table())
        .syntax_theme(syntax_theme(theme))
        .gutter_digits(1)
        .highlight_active_line(false)
        .wrap(true)
        .placeholder("Paste or edit configuration text…")
        .width(None)
        .rows(14)
        .read_only(ed.is_writing())
        .on_edit(move |s: &mut AppState| &mut s.editor_mut(slot).source_input)
        .on_change(move |s: &mut AppState, _| s.editor_mut(slot).changed())
        .build(&theme.detail_kit())
        .key(format!("entity-source-textarea-{}", config.safe_id()))
}

fn history_section(state: &AppState, config: &EntityEditorConfig) -> InspectorSection {
    let theme = &state.theme;
    let safe_id = config.safe_id();
    let history = ids::HISTORY_OPEN.on(format!("{}/{}", config.kind, config.identifier));
    let rows = state
        .editor(config.slot)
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
                .on_press_tx({
                    let history = history.clone();
                    move |s: &mut AppState, tx: &mut Tx| {
                        s.run_command(history.clone(), tx);
                    }
                })
                .build(&theme.kit)
                .opens_page(history)
                .key(format!("entity-view-history-{safe_id}")),
        ),
    );
    InspectorSection::new(body).title("History")
}

fn delete_section(state: &AppState, config: &EntityEditorConfig) -> InspectorSection {
    let theme = &state.theme;
    let slot = config.slot;
    let ed = state.editor(slot);
    if ed.confirm_delete {
        return InspectorSection::new(delete_confirmation(state, config, theme));
    }
    let can = ed.entity.as_ref().and_then(|entity| entity.can.as_ref());
    let delete = can.map(|can| &can.delete_configuration_entity);
    let busy = ed.is_writing();
    let takes = page::takes(ids::EDITOR_DELETE, "Delete", busy, delete);
    let button = Button::new(format!("Delete {}", config.kind))
        .icon(&icons::TRASH)
        .variant(ButtonVariant::Danger)
        .control_size(ControlSize::Regular)
        .page_action(
            ids::EDITOR_DELETE,
            "Delete",
            takes,
            move |s: &mut AppState| {
                let ed = s.editor_mut(slot);
                ed.confirm_delete = true;
                ed.write_error = None;
                s.inspector.open();
            },
        )
        .build(&theme.kit)
        .key(format!("entity-delete-arm-{}", config.safe_id()));
    InspectorSection::new(row().child(button))
}

fn change_footer(state: &AppState, config: &EntityEditorConfig, kit: &Kit) -> El {
    let slot = config.slot;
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
                .disabled(state.editor(slot).saving)
                .on_press(move |s: &mut AppState| discard_edits(s, slot))
                .build(kit)
                .key(format!("entity-discard-{}", config.safe_id())),
        )
}
