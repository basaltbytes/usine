//! Commands are collected while the active page or drawer builds its controls.
//! The scope lasts one render, so a hidden control can't leave a handler behind.

use std::{cell::RefCell, rc::Rc};

use rune::{Cx, Provided, Tx, provided};
use rune_kit::Button;
use usine_rune_core::api::types::Can;

use super::{PaletteAction, PaletteEntry};
use crate::state::AppState;

pub(super) type Handler = Rc<dyn Fn(&mut AppState, &mut Tx)>;

#[derive(Default)]
pub(crate) struct PageCommands(Vec<PaletteEntry>);

impl PageCommands {
    pub(crate) fn collect<T>(
        cx: &mut Cx<AppState>,
        active: bool,
        build: impl FnOnce(&mut Cx<AppState>) -> T,
    ) -> (T, Self) {
        if !active {
            return (build(cx), Self::default());
        }
        let commands = Provided::new(RefCell::new(Self::default()));
        let view = cx.provide(&commands, build);
        (view, commands.take())
    }

    pub(super) fn entries(self) -> Vec<PaletteEntry> {
        self.0
    }
}

pub(crate) fn collecting() -> bool {
    provided::<RefCell<PageCommands>>().is_some()
}

fn register(title: String, subtitle: String, action: PaletteAction) {
    if let Some(commands) = provided::<RefCell<PageCommands>>() {
        let entries = &mut commands.borrow_mut().0;
        let id = format!("page-{}", entries.len());
        entries.push(PaletteEntry {
            id,
            title,
            subtitle,
            action,
        });
    }
}

pub(crate) fn denied(title: impl Into<String>, can: &Can) {
    if can
        .reason
        .as_ref()
        .is_some_and(|r| r.code == "access.denied")
        && let Some(reason) = can.reason_plain()
    {
        register(title.into(), reason, PaletteAction::Denied);
    }
}

pub(crate) fn register_tx(
    title: impl Into<String>,
    handler: impl Fn(&mut AppState, &mut Tx) + 'static,
) {
    register(
        title.into(),
        String::new(),
        PaletteAction::Page(Rc::new(handler)),
    );
}

pub(crate) fn register_action(title: impl Into<String>, handler: impl Fn(&mut AppState) + 'static) {
    register_tx(title, move |s, _| handler(s));
}

pub(crate) fn action_tx<F: Fn(&mut AppState, &mut Tx) + Clone + 'static>(
    title: impl Into<String>,
    handler: F,
) -> F {
    if collecting() {
        register_tx(title, handler.clone());
    }
    handler
}

pub(crate) fn action<F: Fn(&mut AppState) + Clone + 'static>(
    title: impl Into<String>,
    handler: F,
) -> F {
    if collecting() {
        register_action(title, handler.clone());
    }
    handler
}

/// Registers a disabled command for a permission refusal. Older responses omit the capability.
pub(crate) fn permitted(title: &str, can: Option<&Can>) -> bool {
    if let Some(can) = can {
        denied(title, can);
        can.allowed
    } else {
        true
    }
}

pub(crate) trait PageButton {
    fn page_action(
        self,
        title: impl Into<String>,
        enabled: bool,
        handler: impl Fn(&mut AppState) + 'static,
    ) -> Self;
}

impl PageButton for Button {
    fn page_action(
        self,
        title: impl Into<String>,
        enabled: bool,
        handler: impl Fn(&mut AppState) + 'static,
    ) -> Self {
        if !enabled {
            return self.disabled(true);
        }
        if !collecting() {
            return self.on_press(handler);
        }
        let handler = Rc::new(handler);
        self.on_press(action(title, move |s| handler(s)))
    }
}
