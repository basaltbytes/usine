//! The app's alert box: `rune_kit::Callout` whose text always stays inside.

use rune::{El, Icon, text};
use rune_kit::{CalloutVariant, Kit};

/// A tinted alert box. Its title, its description, and every text passed as a child break inside
/// a word that is wider than the box, such as a path or a hash. Put a text in a row to cut it to
/// one line instead.
pub struct Callout {
    inner: rune_kit::Callout,
    variant: CalloutVariant,
    title: Option<String>,
    description: Option<String>,
    label: Option<String>,
    children: Vec<El>,
}

impl Callout {
    fn new(variant: CalloutVariant) -> Self {
        Self {
            inner: rune_kit::Callout::new().variant(variant),
            variant,
            title: None,
            description: None,
            label: None,
            children: Vec::new(),
        }
    }

    pub fn info() -> Self {
        Self::new(CalloutVariant::Info)
    }

    pub fn warning() -> Self {
        Self::new(CalloutVariant::Warning)
    }

    pub fn danger() -> Self {
        Self::new(CalloutVariant::Danger)
    }

    pub fn success() -> Self {
        Self::new(CalloutVariant::Success)
    }

    pub fn neutral() -> Self {
        Self::new(CalloutVariant::Neutral)
    }

    pub fn title(mut self, title: impl Into<String>) -> Self {
        self.title = Some(title.into());
        self
    }

    pub fn description(mut self, description: impl Into<String>) -> Self {
        self.description = Some(description.into());
        self
    }

    pub fn icon(mut self, icon: &'static Icon) -> Self {
        self.inner = self.inner.icon(icon);
        self
    }

    pub fn hide_icon(mut self) -> Self {
        self.inner = self.inner.hide_icon();
        self
    }

    pub fn trailing(mut self, trailing: El) -> Self {
        self.inner = self.inner.trailing(trailing);
        self
    }

    pub fn child(self, child: El) -> Self {
        self.children([child])
    }

    pub fn children(mut self, children: impl IntoIterator<Item = El>) -> Self {
        // Does nothing to a child that isn't a text.
        self.children
            .extend(children.into_iter().map(El::wrap_anywhere));
        self
    }

    pub fn action(mut self, action: El) -> Self {
        self.inner = self.inner.action(action);
        self
    }

    pub fn on_close<S: 'static>(mut self, close: impl Fn(&mut S) + 'static) -> Self {
        self.inner = self.inner.on_close(close);
        self
    }

    /// The accessibility role: `"note"` unless set.
    pub fn role(mut self, role: &'static str) -> Self {
        self.inner = self.inner.role(role);
        self
    }

    /// The accessible name: the title unless set.
    pub fn label(mut self, label: impl Into<String>) -> Self {
        self.label = Some(label.into());
        self
    }

    pub fn build(self, k: &Kit) -> El {
        let title_color = match self.variant {
            CalloutVariant::Info => k.c.info.fg,
            CalloutVariant::Warning => k.c.warning.fg,
            CalloutVariant::Danger => k.c.danger.fg,
            CalloutVariant::Success => k.c.success.fg,
            CalloutVariant::Neutral => k.c.text_base,
        };
        let written = |text: Option<String>| text.filter(|text| !text.trim().is_empty());
        let mut inner = self.inner;
        // The kit's own title and description only break between words.
        if let Some(label) = written(self.label).or_else(|| self.title.clone()) {
            inner = inner.label(label);
        }
        if let Some(title) = written(self.title) {
            inner = inner.child(
                text(title)
                    .key("title")
                    .font(k.ty.ui_medium)
                    .color(title_color)
                    .wrap_anywhere()
                    .w_full(),
            );
        }
        if let Some(description) = written(self.description) {
            inner = inner.child(
                text(description)
                    .key("description")
                    .font(k.ty.ui)
                    .color(k.c.text_base)
                    .wrap_anywhere()
                    .w_full(),
            );
        }
        inner.children(self.children).build(k)
    }
}
