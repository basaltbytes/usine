//! Rows, section headers, and labels of the sidebar tree.

use std::borrow::Cow;

use rune::{Anim, Chord, Color, El, Icon, Key, KeyEvent, Tx, col, el, icon, row, text};

use crate::commands::{CommandCall, OpensPage, ids};
use crate::state::{AppState, PageList, RowItem};
use crate::theme::{UsineTheme, icons, painted};
use crate::ui::components::{HasRowMenu, keycaps, keycaps_on};

const ROW_HEIGHT: f32 = 28.0;
const SUB_LABEL_HEIGHT: f32 = 22.0;
const INDENT: f32 = 14.0;
const PADDING_X: f32 = 8.0;
const CHEVRON: f32 = 12.0;
const CHEVRON_GAP: f32 = 5.0;

/// What a row shows in the space before its icon.
enum Chevron {
    None,
    /// Keeps the row's icon in line with the icons of foldable rows.
    Blank,
    Fold {
        key: String,
        open: bool,
        /// Whether pressing the row itself opens a page, so that only the chevron folds it.
        button: bool,
    },
}

/// One row of the tree: chevron, mark, label, then trailing detail.
pub(super) struct TreeRow {
    label: String,
    chevron: Chevron,
    mark: Option<El>,
    glyph: Option<&'static Icon>,
    detail: Option<El>,
    trailing: Option<El>,
    shortcut: Option<Chord>,
    description: Option<String>,
    help: Option<String>,
    selected: bool,
    lit: bool,
    quiet: bool,
    depth: u8,
}

impl TreeRow {
    pub(super) fn new(label: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            chevron: Chevron::None,
            mark: None,
            glyph: None,
            detail: None,
            trailing: None,
            shortcut: None,
            description: None,
            help: None,
            selected: false,
            lit: false,
            quiet: false,
            depth: 0,
        }
    }

    /// Places the row inside the tree, `depth` levels under a section.
    pub(super) fn nested(mut self, depth: u8) -> Self {
        self.chevron = Chevron::Blank;
        self.depth = depth;
        self
    }

    /// Shows whether the group under this row, saved as `key`, is open. Pressing the row folds it.
    pub(super) fn fold(mut self, key: impl Into<String>, open: bool) -> Self {
        self.chevron = Chevron::Fold {
            key: key.into(),
            open,
            button: false,
        };
        self
    }

    /// Like [`Self::fold`], for a row that opens a page: the chevron folds it.
    pub(super) fn fold_with_chevron(mut self, key: impl Into<String>, open: bool) -> Self {
        self.chevron = Chevron::Fold {
            key: key.into(),
            open,
            button: true,
        };
        self
    }

    pub(super) fn icon(mut self, glyph: &'static Icon) -> Self {
        self.glyph = Some(glyph);
        self
    }

    pub(super) fn mark(mut self, mark: El) -> Self {
        self.mark = Some(mark);
        self
    }

    /// Shows an age, a count, or a harness at the end of the row.
    pub(super) fn detail(mut self, detail: El) -> Self {
        self.detail = Some(detail);
        self
    }

    pub(super) fn trailing(mut self, trailing: El) -> Self {
        self.trailing = Some(trailing);
        self
    }

    /// Shows the keys that do what pressing the row does, after the trailing detail.
    pub(super) fn shortcut(mut self, shortcut: Option<Chord>) -> Self {
        self.shortcut = shortcut;
        self
    }

    /// Says in words what the mark and the trailing detail show.
    pub(super) fn description(mut self, description: impl Into<String>) -> Self {
        self.description = Some(description.into());
        self
    }

    /// Marks an entry that the server could not read.
    pub(super) fn not_loaded(self, theme: &UsineTheme) -> Self {
        let label = "Not loaded";
        let ink = theme.ink(theme.colors.run_failed);
        self.trailing(detail(text(label), ink, theme))
            .description(label)
    }

    pub(super) fn help(mut self, help: impl Into<String>) -> Self {
        self.help = Some(help.into());
        self
    }

    pub(super) fn selected(mut self, selected: bool) -> Self {
        self.selected = selected;
        self
    }

    /// Keeps the row lit as under the pointer, while its menu is open.
    pub(super) fn lit(mut self, lit: bool) -> Self {
        self.lit = lit;
        self
    }

    /// Sets a row that acts on its list apart from the entries of the list: muted, with a blank
    /// where they have an icon.
    pub(super) fn quiet(mut self) -> Self {
        self.quiet = true;
        self
    }

    /// Builds a row that runs `command` on a press.
    pub(super) fn build(
        self,
        key: impl Into<String>,
        theme: &UsineTheme,
        command: impl Into<CommandCall>,
    ) -> El {
        let command = command.into();
        let page = command.clone();
        self.build_with(key.into(), theme, move |s, tx| {
            s.run_command(command.clone(), tx);
        })
        .opens_page(page)
    }

    /// [`Self::build`] for a page of the app, whose row has the menu of a page.
    pub(super) fn build_page(
        self,
        key: impl Into<String>,
        state: &AppState,
        command: impl Into<CommandCall>,
    ) -> El {
        let page = command.into();
        let of = RowItem::Page {
            list: PageList::Sidebar,
            page: page.clone(),
        };
        self.build_item(key.into(), state, page, of)
    }

    /// [`Self::build`] for a row with the menu of `of`.
    pub(super) fn build_item(
        self,
        key: String,
        state: &AppState,
        command: CommandCall,
        of: RowItem,
    ) -> El {
        self.lit(state.row_menu_open(&of))
            .build(key, &state.theme, command)
            .row_menu(of)
    }

    pub(super) fn build_with(
        self,
        key: String,
        theme: &UsineTheme,
        on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
    ) -> El {
        let k = &theme.kit;
        let (selected, lit) = (self.selected, self.lit);
        let line = self
            .build_inert(key, theme)
            .hover_motion(Anim::INSTANT, Anim::INSTANT)
            .focusable(true)
            // Rune draws no ring of its own inside a list, whose edge would clip one around the row.
            .focus_ring(2.0, -2.0, k.c.border_focus)
            .focus_selected(selected);
        // Shows what a trailing control keeps for the pointer or the keyboard.
        let line = k.interactive(line).hover_group();
        let line = if selected {
            // It is lit already, and more light would leave its details too weak.
            line.fill(k.c.pressed).hover(Color::TRANSPARENT)
        } else if lit {
            line.fill(k.c.hover)
        } else {
            line
        };
        line.on_press(on_press)
    }

    /// Builds a row that a press does nothing on.
    pub(super) fn build_inert(self, key: String, theme: &UsineTheme) -> El {
        let k = &theme.kit;
        let (ink, glyph_ink, font) = if self.selected {
            (theme.colors.text, theme.colors.text, k.ty.ui_medium)
        } else if self.quiet {
            (theme.colors.text_muted, theme.colors.text_muted, k.ty.ui)
        } else {
            (
                theme.colors.text_secondary,
                theme.colors.text_muted,
                k.ty.ui,
            )
        };
        let glyph = self.glyph.map(|glyph| match self.quiet {
            true => el().size(16.0, 16.0),
            false => icon(glyph, 16.0).color(glyph_ink),
        });
        // As wide as an icon, so that the labels of a list start at the same place.
        let slot = |mark| row().size(16.0, 16.0).shrink_by(0.0).center().child(mark);
        let mark = self.mark.or(glyph).map(slot);
        let mut line = row()
            .key(key)
            .label(self.label.clone())
            .w_full()
            .h(ROW_HEIGHT)
            .pl(PADDING_X + f32::from(self.depth) * INDENT)
            .pr(PADDING_X)
            .gap(CHEVRON_GAP)
            .center_y()
            .radius(k.radius.md);
        if let Some(description) = self.description {
            line = line.description(description);
        }
        if let Some(shortcut) = self.shortcut {
            line = line.shortcut_hint(shortcut.label());
        }
        if let Some(help) = self.help {
            line = line.help(help);
        }
        let chevron = match self.chevron {
            Chevron::None => None,
            Chevron::Blank => Some(chevron_slot()),
            Chevron::Fold { key, open, button } => {
                line = fold_keys(line, key.clone(), open);
                if button {
                    // Assistive technology presses an expanded row to collapse it. This one
                    // would open its page, so the chevron carries the state.
                    let label = format!("{} {}", if open { "Fold" } else { "Unfold" }, self.label);
                    let action = key.clone();
                    line = line.a11y_action("fold", label.clone(), move |s: &mut AppState, tx| {
                        set_open(s, &action, !open, tx);
                    });
                    Some(
                        chevron(open, theme)
                            .key(format!("nav-fold-{key}"))
                            .label(label)
                            .on_press(move |s: &mut AppState, tx: &mut Tx| {
                                set_open(s, &key, !open, tx);
                            })
                            .role("button")
                            .expanded(open)
                            .focusable(false),
                    )
                } else {
                    line = line.expanded(open);
                    Some(chevron(open, theme))
                }
            }
        };
        line.children(chevron)
            .child(
                row()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .gap(8.0)
                    .center_y()
                    .children(mark.map(El::a11y_hidden))
                    .child(
                        text(self.label)
                            .font(font)
                            .color(ink)
                            .truncate()
                            .grow(1.0)
                            .shrink()
                            .min_w(0.0)
                            .a11y_hidden(),
                    )
                    .children(self.detail.map(|el| {
                        let ink = theme.row_detail_ink(self.selected);
                        detail(el, ink, theme)
                    }))
                    .children(self.trailing)
                    .children(self.shortcut.map(|shortcut| {
                        if self.selected {
                            let fill = painted(k.c.pressed, theme.colors.panel);
                            keycaps_on(shortcut, fill, theme)
                        } else {
                            keycaps(shortcut, theme)
                        }
                    })),
            )
            .role("listitem")
    }
}

/// The frame of a row that reaches both edges of the sidebar and runs `command` on a press. While
/// `lit`, it looks as under the pointer. The caller adds the paddings and what the row shows.
pub(super) fn full_width_row(
    key: String,
    label: String,
    selected: bool,
    lit: bool,
    theme: &UsineTheme,
    command: impl Into<CommandCall>,
) -> El {
    let k = &theme.kit;
    let command = command.into();
    let page = command.clone();
    let line = row()
        .key(key)
        .label(label)
        .w_full()
        .h(ROW_HEIGHT)
        .center_y()
        .hover_motion(Anim::INSTANT, Anim::INSTANT)
        .focusable(true)
        .focus_ring(2.0, -2.0, k.c.border_focus)
        .focus_selected(selected);
    let line = k.interactive(line);
    let line = if selected {
        line.fill(k.c.pressed).hover(Color::TRANSPARENT)
    } else if lit {
        line.fill(k.c.hover)
    } else {
        line
    };
    line.on_press(move |s: &mut AppState, tx: &mut Tx| {
        s.run_command(command.clone(), tx);
    })
    .opens_page(page)
    .role("listitem")
}

/// A row that opens a page and has no details of its own.
pub(super) struct PageRow {
    pub(super) label: &'static str,
    pub(super) glyph: &'static Icon,
    pub(super) key: String,
    pub(super) selected: bool,
    pub(super) page: CommandCall,
}

impl PageRow {
    pub(super) fn build(self, depth: u8, state: &AppState) -> El {
        TreeRow::new(self.label)
            .nested(depth)
            .icon(self.glyph)
            .selected(self.selected)
            .build_page(self.key, state, self.page)
    }
}

fn chevron_slot() -> El {
    row().size(CHEVRON, 16.0).center().shrink_by(0.0)
}

fn chevron(open: bool, theme: &UsineTheme) -> El {
    let glyph = if open {
        &icons::CHEVRON_DOWN
    } else {
        &icons::CHEVRON_RIGHT
    };
    chevron_slot().child(
        icon(glyph, CHEVRON)
            .color(theme.colors.text_faint)
            .a11y_hidden(),
    )
}

/// Folds or unfolds the group saved as `key`.
pub(super) fn set_open(state: &mut AppState, key: &str, open: bool, tx: &mut Tx) {
    state.run_command(fold_command(key, open), tx);
}

/// The command that [`set_open`] runs.
pub(super) fn fold_command(key: &str, open: bool) -> CommandCall {
    let command = if open {
        ids::SIDEBAR_UNFOLD
    } else {
        ids::SIDEBAR_FOLD
    };
    command.on(key)
}

/// Folds an open group on Left and unfolds a closed one on Right, as a file tree does.
fn fold_keys(row: El, key: String, open: bool) -> El {
    row.on_key(move |s: &mut AppState, ev: &KeyEvent, tx| {
        let folds = ev.key == if open { Key::Left } else { Key::Right };
        let plain = !(ev.mods.cmd || ev.mods.ctrl || ev.mods.alt || ev.mods.logo || ev.mods.shift);
        if folds && plain {
            set_open(s, &key, !open, tx);
        }
        folds && plain
    })
}

/// Marks an unread conversation, or a folded group that hides one.
pub(super) fn unread_dot(theme: &UsineTheme) -> El {
    el().size(7.0, 7.0)
        .radius(999.0)
        .shrink_by(0.0)
        .fill(theme.colors.accent)
        .a11y_hidden()
}

/// Small text at the end of a row.
pub(super) fn detail(label: El, ink: Color, theme: &UsineTheme) -> El {
    label
        .font(theme.tabular_xs())
        .color(ink)
        .nowrap()
        .shrink_by(0.0)
        .a11y_hidden()
}

/// The heading above the rows of one project inside a section.
pub(super) fn sub_label(label: &str, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .h(SUB_LABEL_HEIGHT)
        .pl(PADDING_X + INDENT)
        .pr(PADDING_X)
        .center_y()
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.detail_ink)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
}

fn section_group(key: &str, title: &str, theme: &UsineTheme) -> El {
    col()
        .key(format!("section-{key}"))
        .role("group")
        .label(title)
        .w_full()
        .pt(10.0)
        .motion(theme.kit.motion.disclosure)
}

fn section_title(title: &str, lead: El, theme: &UsineTheme) -> El {
    let title = text(title)
        .font(theme.kit.ty.small_medium)
        .color(theme.colors.text_muted)
        .group_color(theme.colors.text)
        .truncate()
        .shrink()
        .min_w(0.0)
        .a11y_hidden();
    let line = row().gap(3.0).center_y().shrink().min_w(0.0);
    line.child(lead).child(title)
}

/// A section that doesn't fold: a faint label at the sidebar's left edge that separates its rows
/// from the section above.
pub(super) fn labelled_section(
    key: &str,
    title: &str,
    action: Option<El>,
    rows: Vec<El>,
    theme: &UsineTheme,
) -> El {
    let label = row()
        .w_full()
        .h(ROW_HEIGHT)
        .px(PADDING_X)
        .center_y()
        .justify_between()
        .child(
            text(title)
                .font(theme.kit.ty.small_medium)
                .color(theme.detail_ink)
                .a11y_hidden(),
        )
        .children(action);
    section_group(key, title, theme).child(label).children(rows)
}

/// A foldable section of the sidebar.
pub(super) struct Section {
    key: Cow<'static, str>,
    title: Cow<'static, str>,
    count: Option<usize>,
    actions: Vec<El>,
    unread: bool,
}

impl Section {
    /// `key` is the fold key of the section.
    pub(super) fn new(
        key: impl Into<Cow<'static, str>>,
        title: impl Into<Cow<'static, str>>,
    ) -> Self {
        Self {
            key: key.into(),
            title: title.into(),
            count: None,
            actions: Vec::new(),
            unread: false,
        }
    }

    pub(super) fn count(mut self, count: usize) -> Self {
        self.count = Some(count);
        self
    }

    /// Adds a button that shows while the pointer or the keyboard is on the header.
    pub(super) fn action(mut self, action: Option<El>) -> Self {
        let action = action.map(|action| action.group_opacity(0.0, 1.0));
        self.actions.extend(action);
        self
    }

    /// Adds a button that always shows.
    pub(super) fn pinned_action(mut self, action: El) -> Self {
        self.actions.push(action);
        self
    }

    /// Whether a row of the section is unread. The header shows it while the section is folded.
    pub(super) fn unread(mut self, unread: bool) -> Self {
        self.unread = unread;
        self
    }

    /// Builds the header, and the rows only while the section is open.
    pub(super) fn build(
        self,
        state: &AppState,
        theme: &UsineTheme,
        rows: impl FnOnce() -> Vec<El>,
    ) -> El {
        let key = self.key;
        let open = state.sidebar_open(&key);
        let unread = self.unread && !open;
        let description = if unread {
            "Unread".to_owned()
        } else {
            self.count.map(|n| format!("{n} items")).unwrap_or_default()
        };
        let header = row()
            .key("section-header")
            .label(self.title.as_ref())
            .description(description)
            .w_full()
            .h(ROW_HEIGHT)
            .px(PADDING_X)
            .gap(6.0)
            .center_y()
            .radius(theme.kit.radius.sm)
            .hover_group()
            .hover_motion(Anim::INSTANT, Anim::INSTANT)
            .child(section_title(&self.title, chevron(open, theme), theme))
            .children(
                self.count
                    .map(|n| detail(text(n.to_string()), theme.detail_ink, theme)),
            )
            .children(unread.then(|| unread_dot(theme)))
            .child(el().grow(1.0))
            .children(self.actions)
            .on_press({
                let key = key.clone();
                move |s: &mut AppState, tx: &mut Tx| set_open(s, &key, !open, tx)
            })
            .role("button")
            .focusable(true)
            .focus_ring(2.0, -2.0, theme.kit.c.border_focus)
            .press_on_return()
            .expanded(open);
        let header = fold_keys(header, key.clone().into_owned(), open);

        let section = section_group(&key, &self.title, theme).child(header);
        if open {
            section.children(rows())
        } else {
            section
        }
    }
}
