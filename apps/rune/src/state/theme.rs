//! The themes that the operator can choose from, and the one that the window shows.

use std::fmt;

use rune::{ColorScheme, Provided, Tx};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::config::is_id_like;

use super::AppState;
use crate::registry::{Owner, Registry};
use crate::theme::{ThemePreset, UsineTheme, default_preset, first_party};

/// The registered themes, and what decides between them.
pub(crate) struct Themes {
    registered: Registry<ThemePreset>,
    /// The ID in `config.json`. A script can register its theme later, or never.
    saved: Option<String>,
    /// The theme of this launch alone, which counts until the operator chooses one.
    launch: Option<ThemePreset>,
    /// The theme that the window shows.
    active: ThemePreset,
}

/// A theme ID that no registered theme has.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnknownTheme {
    id: String,
    known: Vec<String>,
}

impl fmt::Display for UnknownTheme {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "no theme `{}`; use one of {}",
            self.id,
            self.known.join(", ")
        )
    }
}

impl std::error::Error for UnknownTheme {}

impl Default for Themes {
    /// The app's own themes, with the default one active.
    fn default() -> Self {
        let mut themes = Self {
            registered: Registry::default(),
            saved: None,
            launch: None,
            active: default_preset(),
        };
        for preset in first_party() {
            themes.registered.register(Owner::App, preset);
        }
        themes
    }
}

impl Themes {
    /// The themes to choose from, in the order that they were registered.
    pub(crate) fn iter(&self) -> impl Iterator<Item = &ThemePreset> {
        self.registered.iter()
    }

    pub(crate) fn active(&self) -> &ThemePreset {
        &self.active
    }

    /// Names the theme in `config.json` while no theme has its ID.
    pub(super) fn unresolved(&self) -> Option<String> {
        let id = self.saved.as_deref()?;
        if self.registered.get(id).is_some() {
            return None;
        }
        Some(if is_id_like(id) {
            format!("theme \"{id}\" (no such theme)")
        } else {
            "theme (no such theme)".to_owned()
        })
    }

    fn choice(&self) -> ThemePreset {
        let saved = self.saved.as_deref();
        let default = default_preset();
        self.launch
            .as_ref()
            .or_else(|| self.registered.get(saved?))
            .or_else(|| self.registered.get(default.id()))
            .cloned()
            .unwrap_or(default)
    }
}

impl AppState {
    /// Adds a theme of `owner`. It covers another owner's theme with the same ID until its own
    /// owner removes it. The window shows it at once when it is the one that the operator chose.
    pub fn register_theme(&mut self, owner: Owner, preset: ThemePreset) {
        self.themes.registered.register(owner, preset);
        self.show_chosen_theme();
    }

    /// Removes the themes of `owner`. See [`AppState::remove_owner`].
    pub(crate) fn remove_themes(&mut self, owner: &Owner) {
        self.themes.registered.remove_owner(owner);
        self.show_chosen_theme();
    }

    /// Shows theme `id` and saves the choice. Returns whether there is such a theme.
    pub(crate) fn choose_theme(&mut self, id: &str, tx: &mut Tx) -> bool {
        if self.themes.registered.get(id).is_none() {
            return false;
        }
        self.themes.launch = None;
        self.themes.saved = Some(id.to_owned());
        if self.show_chosen_theme() {
            // Colors move at different speeds, so a transition would mix the two themes.
            tx.instant();
        }
        self.send(AppCommand::SetTheme(id.to_owned()));
        true
    }

    /// Takes over the theme ID in `config.json`. Returns whether the window shows another theme.
    pub fn load_theme(&mut self, saved: Option<String>) -> bool {
        self.themes.saved = saved;
        self.show_chosen_theme()
    }

    pub(super) fn on_theme_loaded(&mut self, saved: Option<String>, tx: &mut Tx) {
        if self.load_theme(saved) {
            tx.instant();
        }
    }

    /// Shows theme `id` in place of the saved one, and saves nothing.
    pub fn launch_with_theme(&mut self, id: &str) -> Result<(), UnknownTheme> {
        let Some(preset) = self.themes.registered.get(id) else {
            return Err(UnknownTheme {
                id: id.to_owned(),
                known: self.themes.iter().map(|t| t.id().to_owned()).collect(),
            });
        };
        self.themes.launch = Some(preset.clone());
        self.show_chosen_theme();
        Ok(())
    }

    /// The look of what the system draws, such as the title bar.
    pub fn color_scheme(&self) -> ColorScheme {
        if self.themes.active.is_dark() {
            ColorScheme::Dark
        } else {
            ColorScheme::Light
        }
    }

    /// Returns whether the window shows another theme.
    fn show_chosen_theme(&mut self) -> bool {
        let choice = self.themes.choice();
        if choice == self.themes.active {
            return false;
        }
        self.theme = Provided::new(UsineTheme::new(&choice));
        self.themes.active = choice;
        if let Some(window) = &self.window {
            window.set_color_scheme(self.color_scheme());
        }
        let theme = self.theme.clone();
        for task in self.all_tasks() {
            task.recompute_open_file_diffs(&theme);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use rune::{Color, Runtime};
    use usine_rune_core::commands::BackendEvent;
    use usine_rune_core::config::OperatorConfig;

    use super::*;
    use crate::state::OpenIn;
    use crate::theme::UsineColors;
    use crate::ui::tests::build_scene_runtime;

    const LATTE: &str = "catppuccin-latte";
    const MOCHA: &str = "catppuccin-mocha";

    fn load(rt: &mut Runtime<AppState>, id: &str) {
        rt.update(|state, tx| {
            state.desktop_plugins.settle();
            state.apply_backend_event(BackendEvent::ThemeLoaded(Some(id.to_owned())), tx);
            let config = BackendEvent::OperatorConfigLoaded(Ok(OperatorConfig::default()));
            state.apply_backend_event(config, tx);
        });
    }

    /// Catches a mistyped theme ID that changes nothing without a word, and the theme of a script
    /// that shows only after a restart or stays when its script leaves.
    #[test]
    fn a_theme_id_without_a_theme_is_named_until_a_script_adds_it() {
        let (mut rt, mut sent) = build_scene_runtime("overview");
        load(&mut rt, LATTE);
        assert_eq!(rt.state.themes.active().id(), LATTE);
        assert!(!rt.state.has_error_toast("theme"));

        load(&mut rt, "acme.midnight");
        assert_eq!(rt.state.themes.active().id(), MOCHA);
        assert!(rt.state.has_error_toast("acme.midnight"));

        let acme = Owner::Script("acme".to_owned());
        let colors = UsineColors {
            canvas: Color::BLACK,
            ..UsineColors::mocha()
        };
        let midnight = ThemePreset::new("acme.midnight", "Midnight", colors);
        rt.state.register_theme(acme.clone(), midnight);
        assert_eq!(rt.state.theme.colors.canvas, Color::BLACK);
        rt.state.remove_owner(&acme);
        assert_eq!(rt.state.theme.colors, UsineColors::mocha());
        // None of this is a choice of the operator.
        let mut sent = std::iter::from_fn(|| sent.try_recv().ok());
        assert!(!sent.any(|command| matches!(command, AppCommand::SetTheme(_))));
    }

    /// Catches a `--color-theme` that `config.json` replaces as soon as the app has read it.
    #[test]
    fn the_theme_of_a_launch_outlasts_the_saved_one_until_the_operator_chooses() {
        let (mut rt, _sent) = build_scene_runtime("overview");
        assert!(rt.state.launch_with_theme("mocha").is_err());
        rt.state.launch_with_theme(LATTE).expect("theme");
        load(&mut rt, MOCHA);
        assert_eq!(rt.state.themes.active().id(), LATTE);
        rt.update(|state, tx| assert!(state.choose_theme(MOCHA, tx)));
        assert_eq!(rt.state.themes.active().id(), MOCHA);
    }

    /// Catches the code of a walkthrough that keeps the colors of the former theme, because its
    /// task was behind another tab when the operator chose the new one.
    #[test]
    fn a_task_behind_another_tab_takes_the_theme() {
        let spans = |rt: &Runtime<AppState>| {
            let task = rt.state.active_task.as_ref().expect("a task");
            let diffs = task.walkthrough.file_diff_cache.values();
            let spans = diffs.flat_map(|diff| &diff.spans).flatten();
            spans.map(|span| format!("{span:?}")).collect::<Vec<_>>()
        };
        let (mut rt, _sent) = build_scene_runtime("task-walkthrough");
        rt.update(|state, tx| {
            state.show_tabs();
            let task = state.route.clone();
            assert!(state.run_command("tab.open:nav.overview", tx));
            assert!(state.choose_theme(LATTE, tx));
            state.open_destination(task.into(), OpenIn::Temporary);
        });
        let (mut light, _sent) = build_scene_runtime("task-walkthrough");
        light.update(|state, tx| assert!(state.choose_theme(LATTE, tx)));
        assert!(!spans(&light).is_empty());
        assert_eq!(spans(&rt), spans(&light));
    }
}
