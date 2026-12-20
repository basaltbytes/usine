use super::UsineTheme;
use rune::TextStyle;

impl UsineTheme {
    pub fn heading_xl(&self) -> TextStyle {
        TextStyle::new(20.0, 600.0).lh(28.0).tracking(-0.2)
    }

    pub fn heading_lg(&self) -> TextStyle {
        TextStyle::new(16.0, 600.0).lh(24.0).tracking(-0.1)
    }

    pub fn body(&self) -> TextStyle {
        self.kit.ty.body
    }

    pub fn body_sm(&self) -> TextStyle {
        self.tabular_xs()
    }

    pub fn heading_md(&self) -> TextStyle {
        TextStyle::new(14.0, 600.0).lh(20.0).tracking(-0.1)
    }

    pub fn heading_sm(&self) -> TextStyle {
        TextStyle::new(13.0, 600.0).lh(18.0)
    }

    pub fn display_lg(&self) -> TextStyle {
        TextStyle::new(24.0, 600.0).lh(28.0).features("'tnum' 1")
    }

    pub fn display_md(&self) -> TextStyle {
        TextStyle::new(20.0, 600.0).lh(24.0).features("'tnum' 1")
    }

    pub fn display_sm(&self) -> TextStyle {
        TextStyle::new(16.0, 600.0).lh(20.0).features("'tnum' 1")
    }

    pub fn table_cell(&self) -> TextStyle {
        TextStyle::new(12.0, 400.0).lh(20.0)
    }

    pub fn table_cell_medium(&self) -> TextStyle {
        TextStyle::new(12.0, 500.0).lh(20.0)
    }

    pub fn table_cell_tabular(&self) -> TextStyle {
        TextStyle::new(12.0, 400.0).lh(20.0).features("'tnum' 1")
    }

    pub fn table_cell_tabular_medium(&self) -> TextStyle {
        TextStyle::new(12.0, 500.0).lh(20.0).features("'tnum' 1")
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

    pub fn mono_xs(&self) -> TextStyle {
        TextStyle::new(10.5, 600.0)
            .mono()
            .lh(14.0)
            .features("'tnum' 1")
    }

    pub fn tabular_sm(&self) -> TextStyle {
        TextStyle::new(12.0, 500.0).lh(16.0).features("'tnum' 1")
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

    pub fn badge_xs(&self) -> TextStyle {
        TextStyle::new(11.0, 500.0).lh(14.0)
    }

    pub fn badge_xs_bold(&self) -> TextStyle {
        TextStyle::new(11.0, 600.0).lh(14.0)
    }

    pub fn overline(&self) -> TextStyle {
        TextStyle::new(11.0, 600.0).lh(16.0).tracking(0.5)
    }

    pub fn prose_body(&self) -> TextStyle {
        TextStyle::new(14.0, 400.0).lh(22.0)
    }

    pub fn prose_heading(&self, level: u8) -> TextStyle {
        let (size, lh) = match level {
            1 => (17.0, 24.0),
            2 => (15.0, 22.0),
            _ => (13.0, 20.0),
        };
        TextStyle::new(size, 600.0).lh(lh).tracking(-0.1)
    }
}
