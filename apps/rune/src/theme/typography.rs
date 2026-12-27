use super::UsineTheme;
use rune::TextStyle;

impl UsineTheme {
    pub fn heading_xl(&self) -> TextStyle {
        TextStyle::new(20.0, 600.0).lh(28.0).tracking(-0.2)
    }

    pub fn heading_lg(&self) -> TextStyle {
        TextStyle::new(16.0, 600.0).lh(24.0).tracking(-0.1)
    }

    pub fn document_text(&self) -> TextStyle {
        TextStyle::new(14.0, 400.0).lh(22.0)
    }

    pub fn body(&self) -> TextStyle {
        self.kit.ty.body
    }

    pub fn body_sm(&self) -> TextStyle {
        self.tabular_xs()
    }

    pub fn mono_md(&self) -> TextStyle {
        TextStyle::new(13.0, 500.0).mono().lh(20.0)
    }

    pub fn mono_sm(&self) -> TextStyle {
        TextStyle::new(11.5, 500.0)
            .mono()
            .lh(16.0)
            .features("'tnum' 1")
    }

    pub fn tabular_sm(&self) -> TextStyle {
        TextStyle::new(12.0, 500.0).lh(16.0).features("'tnum' 1")
    }

    /// A number that changes in a row or a fact. Its hyphens are as wide as its digits, so names keep
    /// `Kit::ty.ui`.
    pub fn tabular_ui(&self) -> TextStyle {
        self.kit.ty.ui.features("'tnum' 1")
    }

    pub fn tabular_xs(&self) -> TextStyle {
        TextStyle::new(12.0, 400.0).lh(16.0).features("'tnum' 1")
    }

    pub fn mono_table(&self) -> TextStyle {
        TextStyle::new(12.0, 400.0)
            .mono()
            .lh(20.0)
            .features("'tnum' 1")
    }
}
