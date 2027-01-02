//! The commands of the **Desktop plugins** dialog and its controls.

use usine_rune_core::commands::AppCommand;
use usine_rune_core::plugins::Reveal;

use super::{Command, CommandId, ids, no_surface_over_page};
use crate::ui::desktop_plugins;

pub(super) fn commands() -> Vec<Command> {
    let reveals = |id: CommandId, title: &'static str, reveal: Reveal| {
        Command::new(id, title, move |s, _| {
            s.send(AppCommand::PreparePluginPath(reveal));
        })
    };
    let every_or_one = |command: Command, title: &'static str| {
        // Without a target, the command is about all scripts.
        command
            .titled(move |_| title.into())
            .default_target(|_| Some(String::new()))
            .target_form(|_| true)
    };
    vec![
        every_or_one(
            Command::on_target(ids::DESKTOP_PLUGINS_OPEN, desktop_plugins::open),
            "Desktop plugins",
        )
        .when(no_surface_over_page),
        every_or_one(
            Command::on_target(ids::DESKTOP_PLUGINS_RELOAD, |s, id, _| {
                let id = (!id.is_empty()).then(|| id.to_owned());
                s.desktop_plugins.clear_values(id.as_deref());
                s.send(AppCommand::LoadDesktopPlugins { id });
            }),
            "Reload plugins",
        ),
        Command::new(ids::DESKTOP_PLUGINS_NEW, NEW_PLUGIN, |s, _| {
            desktop_plugins::create::open(s);
        })
        .when(no_surface_over_page),
        Command::on_target(ids::DESKTOP_PLUGINS_TOGGLE, |s, id, _| s.toggle_script(id)).unlisted(),
        reveals(
            ids::DESKTOP_PLUGINS_REVEAL,
            REVEAL_PLUGINS,
            Reveal::PluginsFolder,
        ),
        reveals(ids::INIT_REVEAL, REVEAL_INIT, Reveal::Init),
    ]
}

pub(crate) const NEW_PLUGIN: &str = "New desktop plugin…";

pub(crate) const REVEAL_PLUGINS: &str = if cfg!(target_os = "macos") {
    "Reveal plugins folder in Finder"
} else if cfg!(windows) {
    "Reveal plugins folder in File Explorer"
} else {
    "Open plugins folder"
};

const REVEAL_INIT: &str = if cfg!(target_os = "macos") {
    "Reveal init.js in Finder"
} else if cfg!(windows) {
    "Reveal init.js in File Explorer"
} else {
    "Open the folder of init.js"
};
