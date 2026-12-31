//! The few texts the shell shows outside the web interface (tray, Quit question),
//! in the four languages of the product. The bundled pages have their own copy of
//! the page texts in `../../ui/ui.js`.

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Lang {
    #[default]
    En,
    Es,
    Pt,
    Fr,
}

impl Lang {
    /// From a locale name such as `es-MX`, `pt_BR.UTF-8` or `fr`. English otherwise.
    pub fn from_tag(tag: &str) -> Self {
        let primary = tag.split(['-', '_', '.', '@']).next().unwrap_or("").to_ascii_lowercase();
        match primary.as_str() {
            "es" => Lang::Es,
            "pt" => Lang::Pt,
            "fr" => Lang::Fr,
            _ => Lang::En,
        }
    }

    /// `en`, `es`, `pt` or `fr`.
    pub fn code(self) -> &'static str {
        ["en", "es", "pt", "fr"][self as usize]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Text {
    TrayOpen,
    TrayQuit,
    TrayTooltip,
    PickFolder,
}

impl Text {
    pub const ALL: [Text; 4] = [Text::TrayOpen, Text::TrayQuit, Text::TrayTooltip, Text::PickFolder];
}

pub fn text(lang: Lang, key: Text) -> &'static str {
    let [en, es, pt, fr] = match key {
        Text::TrayOpen => ["Open ghostdev", "Abrir ghostdev", "Abrir o ghostdev", "Ouvrir ghostdev"],
        Text::TrayQuit => ["Quit", "Salir", "Sair", "Quitter"],
        Text::PickFolder => ["Choose a folder", "Elige una carpeta", "Escolha uma pasta", "Choisir un dossier"],
        Text::TrayTooltip => ["ghostdev", "ghostdev", "ghostdev", "ghostdev"],
    };
    [en, es, pt, fr][lang as usize]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locale_names_map_to_the_four_languages() {
        assert_eq!(Lang::from_tag("es-MX"), Lang::Es);
        assert_eq!(Lang::from_tag("pt_BR.UTF-8"), Lang::Pt);
        assert_eq!(Lang::from_tag("FR"), Lang::Fr);
        assert_eq!(Lang::from_tag("en-US"), Lang::En);
        assert_eq!(Lang::from_tag("de-DE"), Lang::En);
        assert_eq!(Lang::from_tag(""), Lang::En);
        assert_eq!(Lang::Pt.code(), "pt");
    }

    #[test]
    fn every_text_exists_in_every_language() {
        for lang in [Lang::En, Lang::Es, Lang::Pt, Lang::Fr] {
            for key in Text::ALL {
                assert!(!text(lang, key).is_empty());
            }
        }
        assert_eq!(text(Lang::Fr, Text::TrayQuit), "Quitter");
    }
}
