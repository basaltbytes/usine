//! The sections that scripts add to the sidebar. A script supplies the items, and the sidebar draws
//! them as its own rows.

use rune::{El, Icon};
use rune_psychoscript::Data;

use super::HostedScript;
use super::draw::{
    Decoded, Drawn, Fields, MAX_TEXT, MAX_WORDS, NOT_AN_ITEM, Press, Shows, whole_number,
};
use super::engine::Running;
use super::register::{AddedSection, MAX_TITLE};
use crate::commands::CommandCall;
use crate::state::{AppState, group_digits};
use crate::ui::shell::sidebar::plugin_section;

/// The most items that the app reads of a section. It checks the command of each in every frame.
const MAX_ITEMS: usize = 500;

/// What a section of the sidebar shows.
#[derive(Debug)]
pub(crate) struct Section {
    /// In place of the title that the section was added with.
    pub title: Option<String>,
    pub items: Vec<SectionItem>,
}

#[derive(Debug)]
pub(crate) struct SectionItem {
    pub label: String,
    pub icon: Option<&'static Icon>,
    /// The detail or the count.
    pub detail: Option<String>,
    press: Option<Press>,
}

impl SectionItem {
    /// The command of a press, unless the script can't run it.
    pub fn command(&self) -> Option<&CommandCall> {
        self.press.as_ref()?.allowed()
    }
}

impl Shows for Section {
    const SLOT: &'static str = "sidebar";

    fn decode(data: &Data) -> Result<Decoded<Self>, String> {
        let fields = match data {
            Data::Nil => return Ok(Decoded::nothing()),
            Data::Map(fields) => Fields(fields),
            _ => return Err(NOT_AN_ITEM.to_owned()),
        };
        let title = fields.text("title", MAX_TITLE)?;
        let given = match fields.get("items") {
            Some(Data::List(items)) => items,
            Some(_) => return Err("items must be a list".to_owned()),
            None => return Err("items is missing".to_owned()),
        };
        let mut unknown: Vec<String> = fields.unknown_to("Rows").cloned().collect();
        let mut warnings = Vec::new();
        if given.len() > MAX_ITEMS {
            warnings.push(format!("left out the items after the first {MAX_ITEMS}"));
        }
        let mut has_both = false;
        let mut items = Vec::new();
        for (at, item) in given.iter().take(MAX_ITEMS).enumerate() {
            let Data::Map(fields) = item else {
                return Err(format!("items[{at}] must be an object"));
            };
            let fields = Fields(fields);
            let (item, both) = read(&fields).map_err(|error| format!("items[{at}]: {error}"))?;
            items.push(item);
            has_both |= both;
            for field in fields.unknown_to("RowsItem") {
                let field = format!("items.{field}");
                if !unknown.contains(&field) {
                    unknown.push(field);
                }
            }
        }
        if has_both {
            warnings.push("an item with a count shows no detail".to_owned());
        }
        Ok(Decoded {
            item: Some(Self {
                title: title.filter(|title| !title.is_empty()),
                items,
            }),
            unknown,
            warnings,
        })
    }

    fn drawn(running: &mut Running) -> &mut Vec<(String, Drawn<Self>)> {
        &mut running.sections
    }

    fn presses(&mut self) -> impl Iterator<Item = &mut Press> {
        self.items.iter_mut().filter_map(|item| item.press.as_mut())
    }
}

/// Reads one item, and whether it has both a detail and a count.
fn read(fields: &Fields<'_>) -> Result<(SectionItem, bool), String> {
    let label = fields.words("label", MAX_WORDS)?;
    let icon = fields.icon()?;
    let detail = fields.text("detail", MAX_TEXT)?;
    let detail = detail.filter(|detail| !detail.is_empty());
    let count = fields.get("count").map(|count| {
        let count = whole_number(count).ok_or("count must be a whole number")?;
        Ok::<_, String>(group_digits(&count.to_string()))
    });
    let count = count.transpose()?;
    let has_both = count.is_some() && detail.is_some();
    let item = SectionItem {
        label,
        icon,
        detail: count.or(detail),
        press: Press::read(fields)?,
    };
    Ok((item, has_both))
}

impl AppState {
    /// The section `full` of a script in the sidebar, or `None` while it has nothing to show. This
    /// enters no script.
    pub(super) fn script_section(
        &self,
        id: &str,
        section: &AddedSection,
        full: &str,
    ) -> Option<El> {
        let running = self.desktop_plugins.get(id)?.running()?;
        let mut drawn = running.sections.iter();
        let (_, drawn) = drawn.find(|(drawn, _)| *drawn == section.id)?;
        Some(match &drawn.item {
            Ok(shown) => {
                let shown = shown.as_ref()?;
                let title = shown.title.as_ref().unwrap_or(&section.title);
                plugin_section::section(self, full, title, &shown.items)
            }
            Err(_) => plugin_section::failed(self, full, &section.title),
        })
    }

    /// Whether the sidebar has the heading of the section `full` of a script, if it lists it.
    pub(crate) fn has_script_section(&self, full: &str) -> bool {
        let Some((id, section)) = full.split_once('.') else {
            return false;
        };
        let script = self.desktop_plugins.get(id);
        let running = script.and_then(HostedScript::running);
        let mut sections = running.into_iter().flat_map(|running| &running.sections);
        sections.any(|(own, drawn)| own == section && !matches!(drawn.item, Ok(None)))
    }
}
