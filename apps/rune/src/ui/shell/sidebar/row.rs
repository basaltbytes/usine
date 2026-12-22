//! Rows, section headers, and labels of the sidebar tree.

use rune::{Anim, El, Icon, Tx, col, el, icon, row, text};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};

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
    Fold(El),
}

/// One row of the tree: chevron, mark, label, then trailing detail.
pub(super) struct TreeRow {
    label: String,
    chevron: Chevron,
    expanded: Option<bool>,
    mark: Option<El>,
    glyph: Option<&'static Icon>,
    trailing: Option<El>,
    description: Option<String>,
    help: Option<String>,
    selected: bool,
    depth: u8,
}

impl TreeRow {
    pub(super) fn new(label: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            chevron: Chevron::None,
            expanded: None,
            mark: None,
            glyph: None,
            trailing: None,
            description: None,
            help: None,
            selected: false,
            depth: 0,
        }
    }

    /// Places the row inside the tree, `depth` levels under a section.
    pub(super) fn nested(mut self, depth: u8) -> Self {
        self.chevron = Chevron::Blank;
        self.depth = depth;
        self
    }

    /// Shows whether the group under this row is open. Pressing the row folds it.
    pub(super) fn fold(mut self, open: bool, theme: &UsineTheme) -> Self {
        self.chevron = Chevron::Fold(chevron(open, theme));
        self.expanded = Some(open);
        self
    }

    /// Like [`Self::fold`], for a row that opens a page: only the chevron folds it.
    pub(super) fn fold_with_chevron(
        mut self,
        fold_key: &'static str,
        open: bool,
        theme: &UsineTheme,
    ) -> Self {
        let verb = if open { "Fold" } else { "Unfold" };
        let button = chevron(open, theme)
            .key(format!("nav-fold-{fold_key}"))
            .label(format!("{verb} {}", self.label))
            .on_press(move |s: &mut AppState| s.set_sidebar_open(fold_key, !open))
            .focusable(false);
        self.chevron = Chevron::Fold(button);
        self.expanded = Some(open);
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

    pub(super) fn trailing(mut self, trailing: El) -> Self {
        self.trailing = Some(trailing);
        self
    }

    /// Says in words what the mark and the trailing detail show.
    pub(super) fn description(mut self, description: impl Into<String>) -> Self {
        self.description = Some(description.into());
        self
    }

    pub(super) fn help(mut self, help: impl Into<String>) -> Self {
        self.help = Some(help.into());
        self
    }

    pub(super) fn selected(mut self, selected: bool) -> Self {
        self.selected = selected;
        self
    }

    pub(super) fn build(
        self,
        key: String,
        theme: &UsineTheme,
        on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
    ) -> El {
        let k = &theme.kit;
        let (ink, glyph_ink, font) = if self.selected {
            (theme.colors.text, theme.colors.text, k.ty.ui_medium)
        } else {
            (
                theme.colors.text_secondary,
                theme.colors.text_muted,
                k.ty.ui,
            )
        };
        let mark = self.mark.map(|mark| mark.shrink_by(0.0)).or_else(|| {
            self.glyph
                .map(|glyph| icon(glyph, 16.0).color(glyph_ink).shrink_by(0.0))
        });
        let chevron = match self.chevron {
            Chevron::None => None,
            Chevron::Blank => Some(chevron_slot()),
            Chevron::Fold(chevron) => Some(chevron),
        };

        let mut line = row()
            .key(key)
            .label(self.label.clone())
            .w_full()
            .h(ROW_HEIGHT)
            .pl(PADDING_X + f32::from(self.depth) * INDENT)
            .pr(PADDING_X)
            .gap(CHEVRON_GAP)
            .center_y()
            .radius(k.radius.md)
            .hover_motion(Anim::INSTANT, Anim::INSTANT)
            .focus_selected(self.selected);
        if let Some(description) = self.description {
            line = line.description(description);
        }
        if let Some(help) = self.help {
            line = line.help(help);
        }
        if let Some(open) = self.expanded {
            line = line.expanded(open);
        }
        line = k.interactive(line);
        if self.selected {
            line = line.fill(k.c.pressed);
        }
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
                    .children(self.trailing),
            )
            .on_press_tx(on_press)
            .role("listitem")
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

/// Faint text at the end of a row: an age, a count, a harness.
pub(super) fn detail(label: impl Into<String>, theme: &UsineTheme) -> El {
    text(label.into())
        .font(theme.tabular_xs())
        .color(theme.colors.text_faint)
        .single_line()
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
                .color(theme.colors.text_faint)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
}

/// A foldable section of the sidebar.
pub(super) struct Section {
    key: &'static str,
    title: &'static str,
    count: Option<usize>,
    action: Option<El>,
}

impl Section {
    pub(super) fn new(key: &'static str, title: &'static str) -> Self {
        Self {
            key,
            title,
            count: None,
            action: None,
        }
    }

    pub(super) fn count(mut self, count: usize) -> Self {
        self.count = Some(count);
        self
    }

    /// A button that shows while the pointer or the keyboard is on the header.
    pub(super) fn action(mut self, action: Option<El>) -> Self {
        self.action = action;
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
        let open = state.sidebar_open(key);
        let header = row()
            .key("section-header")
            .label(self.title)
            .description(self.count.map(|n| format!("{n} items")).unwrap_or_default())
            .w_full()
            .h(ROW_HEIGHT)
            .px(PADDING_X)
            .gap(6.0)
            .center_y()
            .radius(theme.kit.radius.sm)
            .hover_group()
            .hover_motion(Anim::INSTANT, Anim::INSTANT)
            .child(
                row().gap(3.0).center_y().child(chevron(open, theme)).child(
                    text(self.title)
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_muted)
                        .group_color(theme.colors.text)
                        .a11y_hidden(),
                ),
            )
            .children(self.count.map(|n| detail(n.to_string(), theme)))
            .child(el().grow(1.0))
            .children(self.action.map(|action| action.group_opacity(0.0, 1.0)))
            .on_press(move |s: &mut AppState| s.set_sidebar_open(key, !open))
            .role("button")
            .expanded(open);

        let section = col()
            .key(format!("section-{key}"))
            .role("group")
            .label(self.title)
            .w_full()
            .pt(10.0)
            .motion(theme.kit.motion.disclosure)
            .child(header);
        if open {
            section.children(rows())
        } else {
            section
        }
    }
}
