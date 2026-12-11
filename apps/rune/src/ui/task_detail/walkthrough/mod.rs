//! Native GPU `@balade/viewer` (v0.22.0) walkthrough viewer for `TaskDetail`.

pub mod blocks;
pub mod code;
pub mod diagram;
pub mod files;
pub mod inline;
pub mod mermaid;
pub mod nav;
pub mod section;

#[cfg(test)]
mod tests;

use rune::{Color, Cursor, El, Icon, ScrollSpec, TextStyle, Tx, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, Placement, Popover, ScrollBar};
use usine_rune_core::api::types::{TaskOutputView, TaskView};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::walkthrough::{
    FileStatus, OmissionReason, WalkthroughDecodeError, WalkthroughErrorCard, WalkthroughLang,
    WalkthroughPayload, WalkthroughReviewState, diff_size_from_raw, empty_review_state,
    live_head_distance, toggle_file_mark, toggle_section_mark,
};

use crate::state::{AppState, TaskState, full_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::panel_card;
use crate::ui::run_parts::short_prefix;
use crate::ui::task_detail::outputs;

/// Shared rendering context threaded across all walkthrough subviews.
pub struct WalkthroughCtx<'a> {
    pub project_id: &'a str,
    pub repository: &'a str,
    pub run_id: &'a str,
    pub output_name: &'a str,
    pub payload: &'a WalkthroughPayload,
    pub task_state: &'a TaskState,
    pub review: &'a WalkthroughReviewState,
    pub review_ready: bool,
    pub persist_failed: bool,
    pub strings: WalkthroughStrings,
    pub theme: &'a UsineTheme,
}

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
        if self.is_fr() { "généré" } else { "generated" }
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

/// Maps an Octicon icon name from `@balade/core` to our minimalist 16px stroke icon set.
pub fn walkthrough_icon(name: Option<&str>) -> &'static Icon {
    match name.map(str::to_ascii_lowercase).as_deref() {
        Some("book" | "repo" | "overview" | "file-text" | "note") => &icons::BOOK,
        Some("file-diff" | "diff" | "file-code") => &icons::FILE_DIFF,
        Some("code" | "code-square" | "brackets") => &icons::CODE,
        Some("git-commit" | "commit") => &icons::GIT_COMMIT,
        Some("git-branch" | "branch" | "workflow" | "git-fork") => &icons::GIT_BRANCH,
        Some("git-pull-request" | "pull-request" | "pr") => &icons::PULL_REQUEST,
        Some("check" | "check-circle" | "verified" | "beaker" | "test") => &icons::GREEN_CHECK,
        Some("terminal" | "command") => &icons::TERMINAL,
        Some("shield" | "shield-check" | "lock" | "key") => &icons::SHIELD,
        Some("alert" | "warning" | "bug" | "stop") => &icons::ALERT,
        Some("eye" | "preview") => &icons::EYE,
        Some("tag" | "label") => &icons::TAG,
        Some("clock" | "history") => &icons::CLOCK,
        Some("sparkles" | "star" | "light-bulb" | "zap") => &icons::SPARKLES,
        Some("folder" | "file-directory") => &icons::FOLDER,
        Some("search" | "telescope") => &icons::SEARCH,
        Some("pencil" | "edit") => &icons::EDIT,
        Some("link" | "link-external") => &icons::LINK,
        Some("issue-opened" | "info") => &icons::INFO,
        Some("list-unordered" | "checklist" | "tasklist") => &icons::TASKS,
        Some("table" | "columns" | "layout") => &icons::BOARD,
        _ => &icons::LAYERS,
    }
}

/// Maps a [`FileStatus`] to its Catppuccin Mocha semantic color.
pub fn file_status_tone(status: FileStatus, theme: &UsineTheme) -> Color {
    match status {
        FileStatus::A => theme.colors.run_succeeded,
        FileStatus::M => theme.colors.warning,
        FileStatus::D => theme.colors.run_failed,
        FileStatus::R => theme.colors.mauve,
    }
}

/// Escapes `~` and `/` in a section ID so Rune never interprets `/` as a hierarchical key path.
pub fn sanitize_section_key(section_id: &str) -> String {
    section_id.replace('~', "~7E").replace('/', "~2F")
}

/// Stable DOM key for a rendered walkthrough section (for `scroll_into_view_in`).
pub fn section_dom_key(section_id: &str) -> String {
    format!("walkthrough-section-{}", sanitize_section_key(section_id))
}

/// Sets the active walkthrough section, reveals it if currently hidden by `hide_reviewed`, and
/// scrolls it into view inside `walkthrough-sections-scroll`.
pub fn jump_to_section(state: &mut AppState, section_id: String, tx: &mut Tx) {
    if let Some(active) = state.active_task.as_mut() {
        active.walkthrough.active_section = Some(section_id.clone());
        if active.walkthrough.hide_reviewed {
            active
                .walkthrough
                .revealed_sections
                .insert(section_id.clone());
        }
    }
    tx.scroll_into_view_in("walkthrough-sections-scroll", section_dom_key(&section_id));
}

/// Toggles the review mark for `section_id` and dispatches `AppCommand::SaveWalkthroughReview`.
pub fn toggle_section_reviewed(
    state: &mut AppState,
    run_id: String,
    output_name: String,
    section_id: String,
) {
    let key = (run_id.clone(), output_name.clone());
    let (seq, next_state) = {
        let Some(active) = state.active_task.as_mut() else {
            return;
        };
        let Some(Ok(payload)) = active
            .outputs_cache
            .get(&key)
            .and_then(|c| c.decoded_walkthrough.as_ref())
        else {
            return;
        };
        let review = active.walkthrough.reviews.entry(key.clone()).or_default();
        if !review.ready {
            return;
        }
        let current = review
            .state
            .clone()
            .unwrap_or_else(|| empty_review_state(payload));
        let now = chrono::Utc::now().to_rfc3339();
        let updated = toggle_section_mark(payload, &current, &section_id, &now);
        review.state = Some(updated.clone());
        let seq = active.walkthrough.next_review_save_seq(&key);
        (seq, updated)
    };
    state.send(AppCommand::SaveWalkthroughReview {
        run_id,
        name: output_name,
        seq,
        state: next_state,
    });
}

/// Toggles the viewed mark for `(section_id, path)` and dispatches `AppCommand::SaveWalkthroughReview`.
pub fn toggle_file_reviewed(
    state: &mut AppState,
    run_id: String,
    output_name: String,
    section_id: String,
    path: String,
) {
    let key = (run_id.clone(), output_name.clone());
    let (seq, next_state) = {
        let Some(active) = state.active_task.as_mut() else {
            return;
        };
        let Some(Ok(payload)) = active
            .outputs_cache
            .get(&key)
            .and_then(|c| c.decoded_walkthrough.as_ref())
        else {
            return;
        };
        let review = active.walkthrough.reviews.entry(key.clone()).or_default();
        if !review.ready {
            return;
        }
        let current = review
            .state
            .clone()
            .unwrap_or_else(|| empty_review_state(payload));
        let now = chrono::Utc::now().to_rfc3339();
        let updated = toggle_file_mark(payload, &current, &section_id, &path, &now);
        review.state = Some(updated.clone());
        let seq = active.walkthrough.next_review_save_seq(&key);
        (seq, updated)
    };
    state.send(AppCommand::SaveWalkthroughReview {
        run_id,
        name: output_name,
        seq,
        state: next_state,
    });
}

/// Renders the compact diff-size readout (`"{N} files changed  +{add}  −{del}"`) for the tab row.
/// Hidden while loading or when the walkthrough output was pruned.
pub fn diff_size_el(
    output: &TaskOutputView,
    task_state: &TaskState,
    theme: &UsineTheme,
) -> Option<El> {
    if output.pruned_at.is_some() {
        return None;
    }
    let cache = task_state
        .outputs_cache
        .get(&(output.run_id.clone(), output.name.clone()))?;
    if cache.loading || cache.pruned {
        return None;
    }
    let stats = cache
        .decoded_walkthrough
        .as_ref()
        .and_then(|res| res.as_ref().ok())
        .and_then(|p| p.pr.as_ref())
        .map(|pr| pr.stats)
        .or_else(|| cache.value.as_ref().and_then(diff_size_from_raw))?;

    let files_word = if stats.files == 1 { "file" } else { "files" };
    Some(
        row()
            .key("task-walkthrough-diff-size")
            .gap(8.0)
            .center_y()
            .child(
                text(format!("{} {files_word} changed", stats.files))
                    .font(theme.tabular_xs())
                    .color(theme.colors.subtext0),
            )
            .child(
                text(format!("+{}", stats.additions))
                    .font(theme.mono_sm())
                    .color(theme.colors.run_succeeded),
            )
            .child(
                text(format!("−{}", stats.deletions))
                    .font(theme.mono_sm())
                    .color(theme.colors.run_failed),
            ),
    )
}

/// Renders the compact walkthrough selector dropdown + overlay `Popover` when a task has multiple
/// walkthrough outputs.
pub fn picker_el(
    task: &TaskView,
    task_state: &TaskState,
    walkthroughs: &[&TaskOutputView],
    selected: &TaskOutputView,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let trigger_key = "task-walkthrough-picker-btn";
    let active_key = outputs::walkthrough_key(selected);

    let option_label = |w: &TaskOutputView| -> String {
        let loop_short = outputs::run_loop_for(task, &w.run_id);
        match &w.commit {
            Some(sha) => format!("{} · {loop_short}", short_prefix(sha, 7)),
            None => loop_short.to_owned(),
        }
    };

    if task_state.walkthrough.picker_open {
        let mut menu = col().key("task-walkthrough-picker-menu").w_full().gap(2.0);
        for w in walkthroughs {
            let wkey = outputs::walkthrough_key(w);
            let is_active = wkey == active_key;
            let label = option_label(w);
            let rid = w.run_id.clone();
            let name = w.name.clone();
            let pruned = w.pruned_at.is_some();
            menu = menu.child(
                row()
                    .key(format!("walkthrough-pick-{wkey}"))
                    .w_full()
                    .h(28.0)
                    .px(10.0)
                    .gap(8.0)
                    .center_y()
                    .justify_between()
                    .radius(theme.kit.radius.sm)
                    .fill(if is_active {
                        theme.colors.mauve.alpha(0.14)
                    } else {
                        Color::TRANSPARENT
                    })
                    .hover(theme.colors.surface1.alpha(0.75))
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        if let Some(a) = s.active_task.as_mut() {
                            a.walkthrough.picker_open = false;
                            if !is_active {
                                a.selected_walkthrough = Some(wkey.clone());
                                a.walkthrough.reset_for_walkthrough_switch();
                            }
                        }
                        if !pruned {
                            outputs::dispatch_walkthrough_load(s, rid.clone(), name.clone(), false);
                        }
                    })
                    .child(
                        text(label)
                            .font(theme.mono_sm())
                            .color(if is_active {
                                theme.colors.mauve
                            } else {
                                theme.colors.text
                            })
                            .truncate(),
                    )
                    .children(
                        is_active
                            .then(|| icon(&icons::CHECK, 12.0).color(theme.colors.mauve)),
                    ),
            );
        }

        Popover::new("task-walkthrough-picker-popover")
            .anchor_key(trigger_key)
            .placement(Placement::BottomEnd)
            .gutter(4.0)
            .padding(4.0)
            .min_width(210.0)
            .open(true)
            .on_close(|s: &mut AppState| {
                if let Some(a) = s.active_task.as_mut() {
                    a.walkthrough.picker_open = false;
                }
            })
            .child(menu)
            .build_overlay(&theme.kit, overlays);
    }

    Button::new(option_label(selected))
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .trailing(icon(&icons::CHEVRON_DOWN, 12.0).color(theme.colors.subtext0))
        .on_press(|s: &mut AppState| {
            if let Some(a) = s.active_task.as_mut() {
                a.walkthrough.picker_open = !a.walkthrough.picker_open;
            }
        })
        .build(&theme.kit)
        .key(trigger_key)
}

/// Renders an unresolved reference [`WalkthroughErrorCard`] (top-level or per-section).
pub fn error_card_view(
    err: &WalkthroughErrorCard,
    key: String,
    strings: WalkthroughStrings,
    theme: &UsineTheme,
) -> El {
    let mut header = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(icon(&icons::ALERT, 13.5).color(theme.colors.run_failed))
        .child(
            text(err.code.clone())
                .font(theme.mono_sm())
                .color(theme.colors.run_failed),
        );
    if let Some(line) = err.line {
        header = header.child(
            text(format!(":{line}"))
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );
    }

    let mut card = col()
        .key(key)
        .w_full()
        .padding(12.0)
        .gap(6.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.run_failed.alpha(0.08))
        .border(1.0, theme.colors.run_failed.alpha(0.32))
        .child(header)
        .child(
            text(err.message.clone())
                .font(theme.kit.ty.ui)
                .color(theme.colors.text)
                .wrap()
                .w_full(),
        );

    if let Some(reference) = &err.reference {
        card = card.child(
            text(strings.error_at(reference))
                .font(theme.mono_sm())
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
        );
    }

    card
}

fn reset_banner_view(
    run_id: String,
    output_name: String,
    reset_sections: &[String],
    reset_files: &[String],
    strings: WalkthroughStrings,
    theme: &UsineTheme,
) -> El {
    let mut details = Vec::new();
    if !reset_sections.is_empty() {
        details.push(format!("Sections: {}", reset_sections.join(", ")));
    }
    if !reset_files.is_empty() {
        let label = if strings.is_fr() { "Fichiers" } else { "Files" };
        details.push(format!("{label}: {}", reset_files.join(", ")));
    }
    let desc = format!("{} {}", strings.reset_body(), details.join(" · "));

    let dismiss_btn = Button::new(strings.dismiss())
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Mini)
        .on_press(move |s: &mut AppState| {
            if let Some(active) = s.active_task.as_mut()
                && let Some(review) = active
                    .walkthrough
                    .reviews
                    .get_mut(&(run_id.clone(), output_name.clone()))
            {
                review.reset_dismissed = true;
            }
        })
        .build(&theme.kit)
        .key("walkthrough-reset-dismiss");

    Callout::warning()
        .title(strings.reset_title())
        .description(desc)
        .action(dismiss_btn)
        .build(&theme.kit)
        .key("walkthrough-reset-banner")
}

fn stale_banner_view(
    selected: &TaskOutputView,
    pr_head: Option<&str>,
    live_distance: i64,
    strings: WalkthroughStrings,
    theme: &UsineTheme,
) -> Option<El> {
    if selected.pruned_at.is_some() || (!selected.stale && live_distance <= 0) {
        return None;
    }
    let desc = if live_distance > 0 {
        strings.stale_behind_commits(live_distance)
    } else {
        match (selected.commit.as_deref(), pr_head) {
            (Some(c), Some(h)) => {
                strings.stale_commit_mismatch(&short_prefix(c, 7), &short_prefix(h, 7))
            }
            _ => strings.stale_generic().to_owned(),
        }
    };
    Some(
        Callout::warning()
            .title(strings.stale_title())
            .description(desc)
            .build(&theme.kit)
            .key("task-walkthrough-stale"),
    )
}

fn single_column_walkthrough(content: El, theme: &UsineTheme) -> El {
    let scroll = col()
        .key("walkthrough-sections-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(content.w_full().px(24.0).pt(16.0).pb(40.0).gap(16.0))
        .scroll_bar(&theme.kit);

    col()
        .key("task-walkthrough-tab")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(scroll)
}

/// Renders the complete `Walkthrough` tab body.
pub fn view(
    _state: &AppState,
    project_id: &str,
    task: &TaskView,
    task_state: &TaskState,
    walkthroughs: &[&TaskOutputView],
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    let Some(selected) = outputs::selected_walkthrough(walkthroughs, task_state) else {
        return single_column_walkthrough(
            col().child(
                text("No walkthrough available.")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.subtext0),
            ),
            theme,
        );
    };

    let wt_key = (selected.run_id.clone(), selected.name.clone());
    let cache = task_state.outputs_cache.get(&wt_key);

    let pr_head = selected
        .pull_request
        .and_then(|pr_num| {
            task.items
                .iter()
                .find(|i| i.is_pull_request() && i.number == pr_num)
        })
        .or_else(|| task.items.iter().find(|i| i.is_pull_request()))
        .and_then(|i| i.pull_request.as_ref())
        .map(|m| m.head.as_str());

    // Pruned notice.
    if selected.pruned_at.is_some() || cache.is_some_and(|c| c.pruned) {
        let desc = selected
            .pruned_at
            .as_deref()
            .map(|ts| {
                format!(
                    "Output retention removed its content on {}, after its issue or pull request closed.",
                    full_time_label(ts)
                )
            })
            .unwrap_or_else(|| "Output retention removed this walkthrough's content.".to_owned());
        return single_column_walkthrough(
            col().child(
                Callout::info()
                    .title("This walkthrough was removed")
                    .description(desc)
                    .build(&theme.kit)
                    .key("task-walkthrough-pruned"),
            ),
            theme,
        );
    }

    let default_strings = WalkthroughStrings::for_lang(WalkthroughLang::En);

    match cache {
        Some(c) if c.loading => {
            let mut inner = col();
            if let Some(banner) = stale_banner_view(selected, pr_head, 0, default_strings, theme) {
                inner = inner.child(banner);
            }
            single_column_walkthrough(inner.child(loading_skeleton(theme)), theme)
        }
        Some(c) if c.error.is_some() => {
            let err = c.error.clone().unwrap_or_default();
            let rid = selected.run_id.clone();
            let name = selected.name.clone();
            let retry = Button::new("Retry")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    outputs::dispatch_walkthrough_load(s, rid.clone(), name.clone(), true);
                })
                .build(&theme.kit)
                .key("task-walkthrough-retry");
            let mut inner = col();
            if let Some(banner) = stale_banner_view(selected, pr_head, 0, default_strings, theme) {
                inner = inner.child(banner);
            }
            single_column_walkthrough(
                inner.child(
                    Callout::danger()
                        .title("Could not load the walkthrough")
                        .description(err)
                        .action(retry)
                        .build(&theme.kit)
                        .key("task-walkthrough-error"),
                ),
                theme,
            )
        }
        Some(c) => match &c.decoded_walkthrough {
            Some(Ok(payload)) => {
                let review_cache = task_state.walkthrough.reviews.get(&wt_key);
                let review_ready = review_cache.is_some_and(|r| r.ready);
                let persist_failed = review_cache.is_some_and(|r| r.persist_failed);
                let fallback_review = empty_review_state(payload);
                let review = review_cache
                    .and_then(|r| r.state.as_ref())
                    .unwrap_or(&fallback_review);
                let strings = WalkthroughStrings::for_lang(payload.lang);
                let live_distance = live_head_distance(pr_head, payload).unwrap_or(payload.head_distance);

                let ctx = WalkthroughCtx {
                    project_id,
                    repository: &task.repository,
                    run_id: &selected.run_id,
                    output_name: &selected.name,
                    payload,
                    task_state,
                    review,
                    review_ready,
                    persist_failed,
                    strings,
                    theme,
                };

                let mut left_inner = col().w_full().pt(16.0).pb(40.0).gap(18.0);

                if let Some(banner) =
                    stale_banner_view(selected, pr_head, live_distance, strings, theme)
                {
                    left_inner = left_inner.child(banner);
                }

                if let Some(rc) = review_cache
                    && !rc.reset_dismissed
                    && (!rc.reset_sections.is_empty() || !rc.reset_files.is_empty())
                {
                    left_inner = left_inner.child(reset_banner_view(
                        selected.run_id.clone(),
                        selected.name.clone(),
                        &rc.reset_sections,
                        &rc.reset_files,
                        strings,
                        theme,
                    ));
                }

                for (e_idx, err_card) in payload
                    .errors
                    .iter()
                    .filter(|e| e.section_id.is_none())
                    .enumerate()
                {
                    left_inner = left_inner.child(error_card_view(
                        err_card,
                        format!("walkthrough-top-error-{e_idx}"),
                        strings,
                        theme,
                    ));
                }

                left_inner = left_inner.child(section::sections_rail_view(&ctx));

                let left_scroll = col()
                    .key("walkthrough-sections-scroll")
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .h_full()
                    .min_h(0.0)
                    .scroll(ScrollSpec {
                        stick_bottom: false,
                    })
                    .child(left_inner)
                    .scroll_bar(&theme.kit);

                let right_scroll = col()
                    .key("walkthrough-nav-scroll")
                    .w(268.0)
                    .h_full()
                    .min_h(0.0)
                    .scroll(ScrollSpec {
                        stick_bottom: false,
                    })
                    .child(
                        col()
                            .key("walkthrough-nav-rail")
                            .w_full()
                            .pt(16.0)
                            .pb(24.0)
                            .child(nav::walkthrough_nav_view(&ctx)),
                    )
                    .scroll_bar(&theme.kit);

                col()
                    .key("task-walkthrough-tab")
                    .w_full()
                    .grow(1.0)
                    .shrink()
                    .min_h(0.0)
                    .child(
                        row()
                            .key("task-walkthrough-content")
                            .w_full()
                            .grow(1.0)
                            .shrink()
                            .min_h(0.0)
                            .px(24.0)
                            .gap(28.0)
                            .items_stretch()
                            .child(left_scroll)
                            .child(right_scroll),
                    )
            }
            Some(Err(decode_err)) => {
                let (title, body) = WalkthroughStrings::decode_error_copy(decode_err);
                let mut inner = col();
                if let Some(banner) = stale_banner_view(
                    selected,
                    pr_head,
                    0,
                    WalkthroughStrings::for_lang(decode_err.lang()),
                    theme,
                ) {
                    inner = inner.child(banner);
                }
                single_column_walkthrough(
                    inner.child(
                        Callout::danger()
                            .title(title)
                            .description(body)
                            .build(&theme.kit)
                            .key("task-walkthrough-decode-error"),
                    ),
                    theme,
                )
            }
            None => {
                let mut inner = col();
                if let Some(banner) =
                    stale_banner_view(selected, pr_head, 0, default_strings, theme)
                {
                    inner = inner.child(banner);
                }
                single_column_walkthrough(
                    inner.child(
                        Callout::danger()
                            .title("Unreadable walkthrough payload")
                            .description("The walkthrough output could not be decoded.")
                            .build(&theme.kit)
                            .key("task-walkthrough-decode-error"),
                    ),
                    theme,
                )
            }
        },
        None => {
            let rid = selected.run_id.clone();
            let name = selected.name.clone();
            let mut inner = col();
            if let Some(banner) = stale_banner_view(selected, pr_head, 0, default_strings, theme) {
                inner = inner.child(banner);
            }
            single_column_walkthrough(
                inner.child(
                    panel_card(theme).key("task-walkthrough-load-card").child(
                        row()
                            .w_full()
                            .center_y()
                            .justify_between()
                            .gap(12.0)
                            .child(
                                text("Walkthrough ready to load from server.")
                                    .font(theme.kit.ty.ui)
                                    .color(theme.colors.subtext0),
                            )
                            .child(
                                Button::new("Load walkthrough")
                                    .icon(&icons::LAYERS)
                                    .variant(ButtonVariant::Contrast)
                                    .control_size(ControlSize::Small)
                                    .on_press(move |s: &mut AppState| {
                                        outputs::dispatch_walkthrough_load(
                                            s,
                                            rid.clone(),
                                            name.clone(),
                                            false,
                                        );
                                    })
                                    .build(&theme.kit)
                                    .key("task-walkthrough-load-btn"),
                            ),
                    ),
                ),
                theme,
            )
        }
    }
}

fn loading_skeleton(theme: &UsineTheme) -> El {
    col()
        .key("task-walkthrough-loading")
        .w_full()
        .gap(10.0)
        .py(4.0)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(icon(&icons::REFRESH, 14.0).color(theme.colors.subtext0))
                .child(
                    text("Loading walkthrough…")
                        .font(TextStyle::new(13.0, 400.0).lh(18.0))
                        .color(theme.colors.subtext0),
                ),
        )
        .child(
            el().w_full()
                .h(32.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.surface0.alpha(0.50)),
        )
        .child(
            el().w_full()
                .h(96.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.surface0.alpha(0.40)),
        )
}
