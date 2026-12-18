use usine_rune_core::walkthrough::{OmissionReason, WalkthroughDecodeError, WalkthroughLang};

/// Localized English/French chrome strings matching `@balade/viewer` v0.22.0.
#[derive(Clone, Copy)]
pub struct WalkthroughStrings {
    pub lang: WalkthroughLang,
}

impl WalkthroughStrings {
    pub fn for_lang(lang: WalkthroughLang) -> Self {
        Self { lang }
    }

    pub fn is_fr(self) -> bool {
        self.lang == WalkthroughLang::Fr
    }

    pub fn reviewed_progress(self, done: usize, total: usize) -> String {
        if self.is_fr() {
            format!("{done} / {total} relues")
        } else {
            format!("{done} / {total} reviewed")
        }
    }

    pub fn files_viewed(self, done: usize, total: usize) -> String {
        if self.is_fr() {
            format!("{done}/{total} fichiers vus")
        } else {
            format!("{done}/{total} files viewed")
        }
    }

    pub fn hide_reviewed(self) -> &'static str {
        if self.is_fr() {
            "Masquer le relu"
        } else {
            "Hide reviewed"
        }
    }

    pub fn show_reviewed(self) -> &'static str {
        if self.is_fr() {
            "Afficher le relu"
        } else {
            "Show reviewed"
        }
    }

    pub fn next_unreviewed(self) -> &'static str {
        if self.is_fr() {
            "Section suivante à relire"
        } else {
            "Next unreviewed"
        }
    }

    pub fn mark_reviewed(self) -> &'static str {
        if self.is_fr() {
            "Marquer comme relu"
        } else {
            "Mark reviewed"
        }
    }

    pub fn reviewed(self) -> &'static str {
        if self.is_fr() { "Relu" } else { "Reviewed" }
    }

    pub fn marks_not_saved(self) -> &'static str {
        if self.is_fr() {
            "Marques non enregistrées"
        } else {
            "Marks not saved"
        }
    }

    pub fn reset_title(self) -> &'static str {
        if self.is_fr() {
            "Des marques ont été remises à zéro"
        } else {
            "Some marks were reset"
        }
    }

    pub fn reset_body(self) -> &'static str {
        if self.is_fr() {
            "Le contenu a changé depuis votre marque ; ces éléments repassent à relire :"
        } else {
            "The content changed since you marked it, so these went back to unreviewed:"
        }
    }

    pub fn dismiss(self) -> &'static str {
        if self.is_fr() { "Fermer" } else { "Dismiss" }
    }

    pub fn retry(self) -> &'static str {
        if self.is_fr() { "Réessayer" } else { "Retry" }
    }

    pub fn all_sections_reviewed(self) -> &'static str {
        if self.is_fr() {
            "Toutes les sections sont relues"
        } else {
            "All sections reviewed"
        }
    }

    pub fn stale_title(self) -> &'static str {
        if self.is_fr() {
            "Cette visite a du retard sur la pull request"
        } else {
            "This walkthrough is behind the pull request"
        }
    }

    pub fn stale_behind_commits(self, commits: i64) -> String {
        if self.is_fr() {
            if commits == 1 {
                "La visite a 1 commit de retard sur la branche.".to_owned()
            } else {
                format!("La visite a {commits} commits de retard sur la branche.")
            }
        } else if commits == 1 {
            "Walkthrough is 1 commit behind the pull request head.".to_owned()
        } else {
            format!("Walkthrough is {commits} commits behind the pull request head.")
        }
    }

    pub fn stale_commit_mismatch(self, commit: &str, head: &str) -> String {
        if self.is_fr() {
            format!("Elle décrit {commit} ; la branche pointe maintenant vers {head}.")
        } else {
            format!("It describes {commit}; the pull request head is now {head}.")
        }
    }

    pub fn stale_generic(self) -> &'static str {
        if self.is_fr() {
            "De nouveaux commits ont été poussés depuis la génération de cette visite."
        } else {
            "Newer commits have been pushed since this walkthrough was generated."
        }
    }

    pub fn callout_key(self) -> &'static str {
        if self.is_fr() {
            "Point clé"
        } else {
            "Key point"
        }
    }

    pub fn callout_warn(self) -> &'static str {
        if self.is_fr() { "Attention" } else { "Warning" }
    }

    pub fn fields_head(self) -> [&'static str; 3] {
        if self.is_fr() {
            ["Champ", "Type", "Note"]
        } else {
            ["Field", "Kind", "Note"]
        }
    }

    pub fn i18n_head(self) -> [&'static str; 4] {
        if self.is_fr() {
            ["Fichier", "Langue", "Lignes", "Entrées"]
        } else {
            ["File", "Language", "Lines", "Entries"]
        }
    }

    pub fn i18n_entries(self) -> (&'static str, &'static str, &'static str) {
        if self.is_fr() {
            ("nouvelles", "mises à jour", "supprimées")
        } else {
            ("new", "updated", "removed")
        }
    }

    pub fn unknown_block(self, kind: &str) -> String {
        if self.is_fr() {
            format!("Aucun rendu pour les blocs « {kind} ».")
        } else {
            format!("No renderer for “{kind}” blocks.")
        }
    }

    pub fn line_range(self, from: u64, to: u64) -> String {
        if self.is_fr() {
            format!("lignes {from}–{to}")
        } else {
            format!("lines {from}–{to}")
        }
    }

    pub fn code_view_labels(self) -> (&'static str, &'static str, &'static str) {
        if self.is_fr() {
            ("brut", "changements", "diff")
        } else {
            ("plain", "change", "diff")
        }
    }

    pub fn expect_mismatch(self) -> &'static str {
        if self.is_fr() {
            "expect incorrect"
        } else {
            "expect mismatch"
        }
    }

    pub fn expect_mismatch_body(self, quote: &str) -> String {
        if self.is_fr() {
            format!(
                "La première ligne de la plage ne contient pas {quote}. Les lignes ci-dessous sont peut-être les mauvaises."
            )
        } else {
            format!(
                "The first line of this range does not contain {quote}. The lines below may be the wrong ones."
            )
        }
    }

    pub fn files_header(self, count: usize, add: u64, del: u64) -> String {
        if self.is_fr() {
            let s = if count == 1 { "" } else { "s" };
            format!("{count} fichier{s} modifié{s} · +{add} −{del}")
        } else {
            let word = if count == 1 { "file" } else { "files" };
            format!("{count} {word} changed · +{add} −{del}")
        }
    }

    pub fn viewed(self) -> &'static str {
        if self.is_fr() { "Vu" } else { "Viewed" }
    }

    pub fn unified(self) -> &'static str {
        if self.is_fr() { "Unifié" } else { "Unified" }
    }

    pub fn split(self) -> &'static str {
        if self.is_fr() {
            "Côte à côte"
        } else {
            "Split"
        }
    }

    pub fn renamed_from(self, old_path: &str) -> String {
        if self.is_fr() {
            format!("renommé depuis {old_path}")
        } else {
            format!("renamed from {old_path}")
        }
    }

    pub fn generated_tag(self) -> &'static str {
        if self.is_fr() {
            "généré"
        } else {
            "generated"
        }
    }

    pub fn binary_notice(self) -> &'static str {
        if self.is_fr() {
            "Fichier binaire — aucun diff à afficher."
        } else {
            "Binary file — no diff to show."
        }
    }

    pub fn unchanged_notice(self) -> &'static str {
        if self.is_fr() {
            "Aucune modification de contenu."
        } else {
            "No content changes."
        }
    }

    pub fn missing_file_notice(self, path: &str) -> String {
        if self.is_fr() {
            format!("{path} ne fait pas partie des fichiers modifiés de cette pull request.")
        } else {
            format!("{path} is not among the changed files of this pull request.")
        }
    }

    pub fn content_left_out(self, reason: OmissionReason) -> &'static str {
        match (self.is_fr(), reason) {
            (false, OmissionReason::Generated) => {
                "Generated file: the walkthrough holds only its changed lines, so the lines around them cannot be expanded."
            }
            (false, OmissionReason::Large) => {
                "Large file: the walkthrough holds only its changed lines, so the lines around them cannot be expanded."
            }
            (false, OmissionReason::Referenced) => {
                "The walkthrough holds only this file's changed lines, so the lines around them cannot be expanded."
            }
            (false, OmissionReason::Unavailable) => {
                "The whole file could not be loaded, so the lines around the changes cannot be expanded."
            }
            (true, OmissionReason::Generated) => {
                "Fichier généré : la balade ne contient que ses lignes modifiées, les lignes voisines ne peuvent pas être dépliées."
            }
            (true, OmissionReason::Large) => {
                "Fichier volumineux : la balade ne contient que ses lignes modifiées, les lignes voisines ne peuvent pas être dépliées."
            }
            (true, OmissionReason::Referenced) => {
                "La balade ne contient que les lignes modifiées de ce fichier, les lignes voisines ne peuvent pas être dépliées."
            }
            (true, OmissionReason::Unavailable) => {
                "Le fichier complet n’a pas pu être chargé, les lignes voisines des modifications ne peuvent pas être dépliées."
            }
        }
    }

    pub fn mermaid_unavailable(self) -> &'static str {
        if self.is_fr() {
            "Ce diagramme n’a pas pu être tracé ; sa source est affichée à la place."
        } else {
            "This diagram could not be drawn; its source is shown instead."
        }
    }

    pub fn error_at(self, reference: &str) -> String {
        if self.is_fr() {
            format!("à {reference}")
        } else {
            format!("at {reference}")
        }
    }

    pub fn decode_error_copy(err: &WalkthroughDecodeError) -> (&'static str, &'static str) {
        let fr = err.lang() == WalkthroughLang::Fr;
        match err {
            WalkthroughDecodeError::UnsupportedFormat { .. } => {
                if fr {
                    (
                        "Format de balade non pris en charge",
                        "Ce format de balade n’est pas pris en charge. Recompilez la balade, ou mettez à jour l’application qui l’affiche.",
                    )
                } else {
                    (
                        "Unsupported walkthrough format",
                        "This walkthrough payload format is not supported. Recompile the walkthrough or update the app.",
                    )
                }
            }
            WalkthroughDecodeError::Invalid { .. } => {
                if fr {
                    (
                        "Balade illisible",
                        "Les données de la balade ne correspondent pas au format attendu par l’application.",
                    )
                } else {
                    (
                        "Unreadable walkthrough payload",
                        "The walkthrough data does not match the format this viewer reads.",
                    )
                }
            }
        }
    }
}
