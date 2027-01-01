//! A version of a script that this app can run.

use std::cell::OnceCell;
use std::rc::Rc;
use std::sync::Arc;

use rune::Chord;
use usine_rune_core::plugins::contract::{Contributes, EntryDeclaration, SectionDeclaration};
use usine_rune_core::plugins::{
    PluginSource, Refusal, ScriptCode, ScriptFiles, ScriptId, ScriptVersion,
};

use super::imports::Reach;
use super::pages::CardSlot;

/// Code with the manifest and the place that it came with. The host starts, stops, and starts
/// again a whole version, so that code never runs under the manifest of another one.
#[derive(Clone, Debug)]
pub(crate) struct Accepted {
    script: Arc<ScriptVersion>,
    commands: Vec<DeclaredCommand>,
    /// Known once the code was compiled.
    reach: OnceCell<Reach>,
}

/// A command in `plugin.json`, with its default key.
#[derive(Clone, Debug)]
pub(crate) struct DeclaredCommand {
    pub id: String,
    pub title: String,
    pub key: Option<Chord>,
}

/// What a `plugin.json` declares.
pub(crate) struct Declared<'a> {
    pub commands: &'a [DeclaredCommand],
    pub entries: &'a [EntryDeclaration],
    pub sections: &'a [SectionDeclaration],
    pub cards: Vec<DeclaredCard<'a>>,
}

/// A card on Overview, a section of an inspector, or a page.
pub(crate) struct DeclaredCard<'a> {
    pub slot: CardSlot,
    pub id: &'a str,
    pub title: &'a str,
    /// Only a page has one.
    pub icon: Option<&'a str>,
    pub position: Option<u16>,
}

impl Accepted {
    pub fn new(files: &ScriptFiles) -> Result<Rc<Self>, Refusal> {
        let script = files.version().map_err(Clone::clone)?;
        let declared = script.contributes().into_iter().flat_map(|c| &c.commands);
        let commands = declared.enumerate().map(|(index, command)| {
            let key = command.key.as_deref().map(str::parse).transpose();
            let key = key.map_err(|_| {
                let field = format!("contributes.commands[{index}].key");
                Refusal::Files(format!("{field} isn't a key chord"))
            })?;
            Ok(DeclaredCommand {
                id: command.id.clone(),
                title: command.title.clone(),
                key,
            })
        });
        Ok(Rc::new(Self {
            commands: commands.collect::<Result<_, _>>()?,
            script: Arc::clone(script),
            reach: OnceCell::new(),
        }))
    }

    pub fn script(&self) -> &Arc<ScriptVersion> {
        &self.script
    }

    pub fn id(&self) -> &ScriptId {
        self.script.id()
    }

    pub fn name(&self) -> &str {
        self.script.name()
    }

    /// The version in its `plugin.json`.
    pub fn number(&self) -> Option<&str> {
        self.script.number()
    }

    pub fn code(&self) -> &ScriptCode {
        self.script.code()
    }

    /// Notes what the code reaches. Each compile finds the same.
    pub fn set_reach(&self, reach: Reach) {
        self.reach.get_or_init(|| reach);
    }

    /// Whether `files` differ from this version only in files that it doesn't use. Before it was
    /// compiled, any difference counts.
    pub fn is_same_in(&self, files: &ScriptFiles) -> bool {
        let (Some(reach), Ok(other)) = (self.reach.get(), files.version()) else {
            return false;
        };
        self.script.is_same_at(other, reach.paths())
    }

    /// What `plugin.json` declares, or `None` for `init.js`, which registers in code.
    pub fn declared(&self) -> Option<Declared<'_>> {
        let Contributes { slots, pages, .. } = self.script.contributes()?;
        let agent = sections_of(CardSlot::AgentInspector, &slots.inspector_agent);
        let worker = sections_of(CardSlot::WorkerInspector, &slots.inspector_worker);
        let cards = slots.overview.iter().map(|card| DeclaredCard {
            slot: CardSlot::Overview,
            id: &card.id,
            title: &card.title,
            icon: None,
            position: card.position,
        });
        let pages = pages.iter().map(|page| DeclaredCard {
            slot: CardSlot::Page,
            id: &page.id,
            title: &page.title,
            icon: Some(&page.icon),
            position: None,
        });
        Some(Declared {
            commands: &self.commands,
            entries: &slots.status_bar,
            sections: &slots.sidebar,
            cards: agent.chain(worker).chain(cards).chain(pages).collect(),
        })
    }

    pub fn unknown_fields(&self) -> UnknownFields {
        match self.script.source() {
            Some(PluginSource::LaunchOption) => UnknownFields::Refuse,
            Some(PluginSource::Installed) | None => UnknownFields::Ignore,
        }
    }
}

fn sections_of(
    slot: CardSlot,
    sections: &[SectionDeclaration],
) -> impl Iterator<Item = DeclaredCard<'_>> {
    sections.iter().map(move |section| DeclaredCard {
        slot,
        id: &section.id,
        title: &section.title,
        icon: None,
        position: section.position,
    })
}

/// What becomes of a field that the contract doesn't have.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UnknownFields {
    /// Whoever writes the plugin hears about a typo at once.
    Refuse,
    Ignore,
}
