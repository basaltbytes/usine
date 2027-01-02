//! The nodes of `@usine/desktop/ui` that the app draws with its own components. The engine draws the
//! others.

mod charts;
mod controls;
mod forms;
mod labels;
mod look;
mod table;
mod texts;
mod times;

use std::rc::Rc;

use rune::{El, Tx};
use rune_psychoscript::{Data, HostNode, NodeArgs, Prop};
use serde::de::DeserializeOwned;
use usine_rune_core::plugins::contract::{self, Shape};

use super::draw;
use super::values::States;
use crate::slots::Tone;
use crate::state::AppState;
use crate::theme::UsineTheme;
pub(super) use look::{Look, text_styles};
pub(super) use times::{Clocks, card_clocks};

type Build = fn(&NodeArgs, Vec<El>, &str, &UsineTheme) -> Result<El, String>;

const NODES: [(&str, Build); 16] = [
    ("icon", labels::icon),
    ("pill", labels::pill),
    ("status", labels::status),
    ("heading", labels::heading),
    ("callout", labels::callout),
    ("empty", labels::empty),
    ("button", controls::button),
    ("iconButton", controls::icon_button),
    ("link", controls::link),
    ("table", table::table),
    ("markdown", texts::markdown),
    ("code", texts::code),
    ("diff", texts::diff),
    ("meter", charts::meter),
    ("sparkline", charts::sparkline),
    ("bars", charts::bars),
];

type BuildTime = fn(&NodeArgs, &Clocks, &UsineTheme) -> Result<El, String>;

const TIMES: [(&str, BuildTime); 2] = [
    ("elapsed", times::elapsed),
    ("relativeTime", times::relative_time),
];

type BuildForm = fn(&NodeArgs, &Rc<States>) -> Result<El, String>;

const FORMS: [(&str, BuildForm); 1] = [("switch", forms::switch)];

/// The app's nodes in the current theme of `look`. Those that count show `clocks`, and those that
/// the user changes show `states`.
pub(super) fn host_nodes(
    look: &Look,
    clocks: Clocks,
    states: Rc<States>,
) -> impl Iterator<Item = HostNode> {
    let clocks = Rc::new(clocks);
    let times = TIMES.into_iter().map(move |(name, build)| {
        let (look, clocks) = (look.clone(), Rc::clone(&clocks));
        HostNode::new(name, move |args| build(args, &clocks, &look.theme())).props(|_| true)
    });
    let nodes = NODES.into_iter().map(|(name, build)| {
        let look = look.clone();
        // `ui.js` has left only the fields of the contract.
        HostNode::new(name, move |args| {
            let children = std::mem::take(&mut args.children);
            let lead = args.content().unwrap_or_default().to_owned();
            build(args, children, &lead, &look.theme())
        })
        .props(|_| true)
    });
    let forms = FORMS.into_iter().map(move |(name, build)| {
        let states = Rc::clone(&states);
        HostNode::new(name, move |args| build(args, &states)).props(|_| true)
    });
    nodes.chain(times).chain(forms)
}

/// The shapes of the properties of the nodes and of their parts.
pub(super) fn shapes() -> impl Iterator<Item = &'static Shape> {
    const PARTS: [&str; 3] = ["RichPart", "TableColumn", "TableRow"];
    let holds = |shape: &&Shape| shape.name.ends_with("Props") || PARTS.contains(&shape.name);
    contract::SHAPES.iter().filter(holds)
}

fn read<T: DeserializeOwned>(args: &NodeArgs, name: &str) -> Result<T, String> {
    let data = args.data(name).unwrap_or(Data::Nil);
    data.decode().map_err(|error| format!("{name}: {error}"))
}

fn text(args: &NodeArgs, name: &str) -> Result<Option<String>, String> {
    match args.get(name) {
        None => Ok(None),
        Some(Prop::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(format!("{name} must be text")),
    }
}

fn flag(args: &NodeArgs, name: &str) -> Result<bool, String> {
    match args.get(name) {
        None => Ok(false),
        Some(Prop::Bool(on)) => Ok(*on),
        Some(_) => Err(format!("{name} must be true or false")),
    }
}

fn tone(args: &NodeArgs) -> Result<Tone, String> {
    let Some(name) = text(args, "tone")? else {
        return Ok(Tone::Neutral);
    };
    draw::tone(&name).ok_or_else(|| format!("there is no tone \"{name}\""))
}

fn glyph(name: &str) -> Result<&'static rune::Icon, String> {
    draw::icon(name).ok_or_else(|| format!("there is no icon \"{name}\""))
}

fn glyph_of(args: &NodeArgs) -> Result<Option<&'static rune::Icon>, String> {
    text(args, "icon")?.map(|name| glyph(&name)).transpose()
}

/// What runs the script's `onPress`.
fn press(args: &NodeArgs) -> Option<impl Fn(&mut AppState, &mut Tx) + 'static> {
    let press = args.press_later("onPress")?;
    Some(move |state: &mut AppState, tx: &mut Tx| press.run(state, tx, Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a node that the types offer and that has no properties for `ui.js`, or no component.
    #[test]
    fn every_host_node_is_in_the_contract() {
        let ui = contract::MODULES
            .iter()
            .find(|module| module.name == "@usine/desktop/ui")
            .expect("the ui module");
        let of_engine = [
            "row",
            "col",
            "box",
            "spacer",
            "text",
            "rich",
            "each",
            "virtualList",
        ];
        let of_app = ui.functions.iter().filter(|name| !of_engine.contains(name));
        let others = TIMES.iter().map(|(name, _)| name);
        let others = others.chain(FORMS.iter().map(|(name, _)| name));
        assert!(of_app.eq(NODES.iter().map(|(name, _)| name).chain(others)));
    }
}
