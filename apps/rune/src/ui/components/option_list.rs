use std::rc::Rc;

use rune::{Cursor, El, ScrollSpec, col, icon, row, text};
use rune_kit::ScrollBar;
use rune_kit::headless::{Listbox, ListboxItem};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};

type Pick = Rc<dyn Fn(&mut AppState, &str)>;

const MAX_HEIGHT: f32 = 190.0;

/// The app's list of values to pick one from, all in view in a box that scrolls. The arrow keys
/// move through it, and Enter or Space picks.
pub struct OptionList {
    key: String,
    name: String,
    options: Vec<ListOption>,
    pick: Option<Pick>,
}

struct ListOption {
    id: String,
    label: String,
    mark: El,
    selected: bool,
}

impl OptionList {
    /// `name` is what a screen reader calls the list.
    pub fn new(key: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            name: name.into(),
            options: Vec::new(),
            pick: None,
        }
    }

    /// Adds the option `label` with the key `{key}-item-{id}`, after its `mark`.
    pub fn option(
        mut self,
        id: impl Into<String>,
        label: impl Into<String>,
        mark: El,
        selected: bool,
    ) -> Self {
        self.options.push(ListOption {
            id: id.into(),
            label: label.into(),
            mark,
            selected,
        });
        self
    }

    /// Calls `f` with the label of the option that the operator picks.
    pub fn on_pick(mut self, f: impl Fn(&mut AppState, &str) + 'static) -> Self {
        self.pick = Some(Rc::new(f));
        self
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "every other list of options in the app is this component"
    )]
    pub fn build(self, theme: &UsineTheme) -> El {
        let labels: Vec<_> = self.options.iter().map(|o| o.label.clone()).collect();
        let items = self.options.into_iter().map(|option| {
            let ListOption {
                id,
                label,
                mark,
                selected,
            } = option;
            let visual = option_el(&label, mark, selected, theme);
            ListboxItem::new(id, label)
                .selected(selected)
                .visual(theme.kit.focus_ring(visual, 2.0, -2.0))
        });
        let mut list = Listbox::new(self.key)
            .label(self.name)
            .container(col().w_full().gap(4.0))
            .items(items);
        if let Some(pick) = self.pick {
            list = list.on_choose(move |s: &mut AppState, index, _| {
                if let Some(label) = labels.get(index) {
                    pick(s, label);
                }
            });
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

fn option_el(label: &str, mark: El, selected: bool, theme: &UsineTheme) -> El {
    let (fill, border) = if selected {
        (
            theme.colors.accent.alpha(0.14),
            tone_border(theme.colors.accent),
        )
    } else {
        (theme.colors.panel, theme.colors.border_subtle)
    };
    row()
        .w_full()
        .px(8.0)
        .py(6.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .radius(theme.kit.radius.sm)
        .cursor(Cursor::Pointer)
        .fill(fill)
        .border(1.0, border)
        .hover_fill(theme.colors.surface)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .shrink()
                .min_w(0.0)
                .child(mark)
                .child(
                    text(label.to_owned())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .truncate(),
                ),
        )
        .children(selected.then(|| icon(&icons::CHECK, 14.0).color(theme.colors.accent)))
}

#[cfg(test)]
mod tests {
    use rune::accesskit::Role;
    use rune::{Key, KeyEvent, TextEdit, el};

    use super::OptionList;
    use crate::state::AppState;
    use crate::ui::tests_layout::mount_scene;

    fn list(state: &AppState) -> rune::El {
        let options = ["core", "web", "docs"].into_iter();
        let list = options.fold(OptionList::new("list", "Repositories"), |list, name| {
            let picked = state.palette_query.text == name;
            list.option(name, name, el(), picked)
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
