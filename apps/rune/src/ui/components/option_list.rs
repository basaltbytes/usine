use std::rc::Rc;

use rune::{Cursor, El, ScrollSpec, col, icon, row, text};
use rune_kit::ScrollBar;
use rune_kit::headless::{Listbox, ListboxItem};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::markdown::sanitize_key_segment;

use super::Pill;

type Pick = Rc<dyn Fn(&mut AppState, &str)>;

const MAX_HEIGHT: f32 = 190.0;

/// The app's list of values to pick one from, all in view in a box that scrolls. The arrow keys
/// move through it, and Enter or Space picks.
pub struct OptionList {
    key: String,
    name: String,
    options: Vec<ListOption>,
    full_height: bool,
    disabled: bool,
    pick: Option<Pick>,
}

/// A value of an [`OptionList`].
pub struct ListOption {
    value: String,
    label: String,
    description: Option<String>,
    tag: Option<&'static str>,
    mark: Option<El>,
    mono: bool,
    selected: bool,
}

impl ListOption {
    pub fn new(value: impl Into<String>, label: impl Into<String>) -> Self {
        Self {
            value: value.into(),
            label: label.into(),
            description: None,
            tag: None,
            mark: None,
            mono: false,
            selected: false,
        }
    }

    /// An option whose label is its value, such as the name of a repository.
    pub fn name(name: &str) -> Self {
        Self {
            mono: true,
            ..Self::new(name, name)
        }
    }

    /// Adds a line below the label.
    pub fn description(mut self, text: impl Into<String>) -> Self {
        self.description = Some(text.into());
        self
    }

    /// Adds a word after the label.
    pub fn tag(mut self, tag: &'static str) -> Self {
        self.tag = Some(tag);
        self
    }

    pub fn mark(mut self, mark: El) -> Self {
        self.mark = Some(mark);
        self
    }

    pub fn selected(mut self, selected: bool) -> Self {
        self.selected = selected;
        self
    }
}

impl OptionList {
    /// `name` is what a screen reader calls the list.
    pub fn new(key: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            name: name.into(),
            options: Vec::new(),
            full_height: false,
            disabled: false,
            pick: None,
        }
    }

    /// Adds an option with the key `{key}-item-{value}`.
    pub fn option(mut self, option: ListOption) -> Self {
        self.options.push(option);
        self
    }

    /// Shows every option, for a list that is short enough for the page.
    pub fn full_height(mut self) -> Self {
        self.full_height = true;
        self
    }

    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }

    /// Calls `f` with the value of the option that the operator picks.
    pub fn on_pick(mut self, f: impl Fn(&mut AppState, &str) + 'static) -> Self {
        self.pick = Some(Rc::new(f));
        self
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "every other list of options in the app is this component"
    )]
    pub fn build(self, theme: &UsineTheme) -> El {
        let values: Vec<_> = self.options.iter().map(|o| o.value.clone()).collect();
        let disabled = self.disabled;
        let items = self.options.into_iter().map(|option| {
            let selected = option.selected;
            let words = [Some(option.label.as_str()), option.tag];
            let words = words.into_iter().chain([option.description.as_deref()]);
            let name = words.flatten().collect::<Vec<_>>().join(", ");
            let id = sanitize_key_segment(&option.value);
            let visual = option_el(option, disabled, theme);
            ListboxItem::new(id, name)
                .selected(selected)
                .disabled(disabled)
                .visual(theme.kit.focus_ring(visual, 2.0, -2.0))
        });
        let mut list = Listbox::new(self.key)
            .label(self.name)
            .container(col().w_full().gap(4.0))
            .items(items);
        if let Some(pick) = self.pick {
            list = list.on_choose(move |s: &mut AppState, index, _| {
                if let Some(value) = values.get(index) {
                    pick(s, value);
                }
            });
        }
        if self.full_height {
            return list.build();
        }
        col()
            .w_full()
            .max_h(MAX_HEIGHT)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(list.build())
            .scroll_bar_styled(theme.scroll_bar())
    }
}

fn option_el(option: ListOption, disabled: bool, theme: &UsineTheme) -> El {
    let selected = option.selected;
    let (fill, border) = if selected {
        (
            theme.colors.accent.alpha(0.14),
            tone_border(theme.colors.accent),
        )
    } else {
        (theme.colors.panel, theme.colors.border_subtle)
    };
    let font = if option.mono {
        theme.mono_sm()
    } else {
        theme.kit.ty.ui
    };
    let label = text(option.label)
        .font(font)
        .color(theme.colors.text)
        .truncate();
    let tag = option.tag.map(|tag| {
        Pill::new(tag)
            .tone(theme.colors.text_secondary)
            .compact()
            .build(theme)
    });
    let description = option.description.map(|description| {
        text(description)
            .font(theme.kit.ty.small)
            .color(if selected {
                theme.colors.text_secondary
            } else {
                theme.colors.text_muted
            })
            .wrap()
    });
    let option = row()
        .w_full()
        .px(8.0)
        .py(6.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .radius(theme.kit.radius.sm)
        .fill(fill)
        .border(1.0, border)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .shrink()
                .min_w(0.0)
                .children(option.mark)
                .child(
                    col()
                        .shrink()
                        .min_w(0.0)
                        .gap(2.0)
                        .child(row().gap(6.0).center_y().child(label).children(tag))
                        .children(description),
                ),
        )
        .children(selected.then(|| {
            icon(&icons::CHECK, 14.0)
                .color(theme.colors.accent)
                .shrink_by(0.0)
        }));
    if disabled {
        option.opacity(0.5)
    } else {
        option
            .cursor(Cursor::Pointer)
            .hover(theme.colors.hover_subtle)
    }
}

#[cfg(test)]
mod tests {
    use rune::rune_a11y::Role;
    use rune::{Key, KeyEvent, TextEdit};

    use super::{ListOption, OptionList};
    use crate::state::AppState;
    use crate::ui::tests_layout::mount_scene;

    fn list(state: &AppState) -> rune::El {
        let options = ["core", "web", "docs"].into_iter();
        let list = options.fold(OptionList::new("list", "Repositories"), |list, name| {
            let picked = state.palette_query.text == name;
            list.option(ListOption::name(name).selected(picked))
        });
        list.on_pick(|s, name| s.palette_query = TextEdit::new(name))
            .build(&state.theme)
    }

    /// Catches a list that the arrow keys don't move through, that Enter doesn't pick from, or that
    /// doesn't tell assistive technology which option is picked.
    #[test]
    fn the_keyboard_picks_an_option() {
        let (mut rt, _sent) = mount_scene("controls", (1360.0, 860.0), |state| {
            state.scene_page = Some(list);
        });
        rt.update(|_, tx| tx.focus("list-item-core", true));
        rt.frame(1.0 / 60.0);
        for key in [Key::Down, Key::Down, Key::Up, Key::Enter] {
            rt.key(KeyEvent::from(key));
            rt.frame(1.0 / 60.0);
        }
        let tree = rt.accessibility_tree();
        let options = tree.nodes.iter().map(|(_, node)| node);
        let options = options.filter(|node| node.role() == Role::ListBoxOption);
        let picked = options.filter(|node| node.is_selected() == Some(true));
        let picked: Vec<_> = picked.filter_map(|node| node.label()).collect();
        assert_eq!(picked, ["web"]);
    }
}
