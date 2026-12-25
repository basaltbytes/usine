//! What the disk keeps of the comments.

use rune::TextEdit;
use rune_kit::diff::Side;
use usine_rune_core::config::{
    DiffSide, InvalidQuote, ReviewComments, SavedComment, SavedDraft, SavedLines, SavedQuote,
    SavedReview, SavedTarget,
};

use super::comments::{DiffComment, DiffComments, PullComments};
use super::quote::{Quote, Selection};
use super::{Draft, DraftTarget, SelectionProblem};

fn save_lines(range: &Selection) -> Result<SavedLines, InvalidQuote> {
    let side = match range.side {
        Side::Old => DiffSide::Old,
        Side::New => DiffSide::New,
    };
    SavedLines::new(range.path.clone(), side, range.from, range.to)
}

fn save_quote(quote: &Quote) -> Result<SavedQuote, InvalidQuote> {
    let lines = save_lines(&quote.range)?;
    SavedQuote::new(lines, quote.commit.clone(), quote.text.clone())
}

fn load_lines(saved: &SavedLines, pull: u64) -> Selection {
    Selection {
        path: saved.path().to_owned(),
        side: match saved.side() {
            DiffSide::Old => Side::Old,
            DiffSide::New => Side::New,
        },
        from: saved.from(),
        to: saved.to(),
        pull,
    }
}

fn load_quote(saved: &SavedQuote, pull: u64) -> Quote {
    Quote {
        range: load_lines(saved.lines(), pull),
        commit: saved.commit().to_owned(),
        text: saved.text().to_owned(),
    }
}

fn save_comment(comment: &DiffComment) -> Result<SavedComment, InvalidQuote> {
    Ok(SavedComment {
        id: comment.id,
        destination: comment.destination.clone(),
        quote: save_quote(&comment.quote)?,
        text: comment.text.clone(),
        state: comment.state.clone(),
    })
}

fn save_draft(draft: &Draft) -> Result<SavedDraft, InvalidQuote> {
    Ok(SavedDraft {
        target: match &draft.target {
            DraftTarget::Comment(id) => SavedTarget::Comment(*id),
            DraftTarget::Lines(Ok(quote)) => SavedTarget::Lines(save_quote(quote)?),
            DraftTarget::Lines(Err(refused)) => SavedTarget::Refused {
                lines: save_lines(&refused.range)?,
                problem: refused.problem,
            },
        },
        text: draft.input.text.clone(),
        destination: draft.destination.clone(),
    })
}

fn load_draft(saved: SavedDraft, pull: u64) -> Draft {
    Draft {
        target: match saved.target {
            SavedTarget::Comment(id) => DraftTarget::Comment(id),
            SavedTarget::Lines(quote) => DraftTarget::Lines(Ok(load_quote(&quote, pull))),
            SavedTarget::Refused { lines, problem } => {
                let range = load_lines(&lines, pull);
                DraftTarget::Lines(Err(SelectionProblem { range, problem }))
            }
        },
        input: TextEdit::new(saved.text),
        destination: saved.destination,
    }
}

/// A quote comes from the diff, so it's always valid. One that isn't would make the whole file
/// unreadable at the next start.
fn valid<T>(saved: Result<T, InvalidQuote>) -> Option<T> {
    saved
        .inspect_err(|error| tracing::error!(%error, "Can't save a comment on diff lines"))
        .ok()
}

impl DiffComments {
    pub(super) fn load(&mut self, saved: ReviewComments) {
        let review = |saved: SavedReview| {
            let pull = saved.key.pull;
            let comments = saved.comments.into_iter().map(|saved| DiffComment {
                id: saved.id,
                destination: saved.destination,
                quote: load_quote(&saved.quote, pull),
                text: saved.text,
                state: saved.state,
            });
            let review = PullComments {
                comments: comments.collect(),
                draft: saved.draft.map(|draft| load_draft(draft, pull)),
                deleted: None,
            };
            (saved.key, review)
        };
        self.reviews = saved.0.into_iter().map(review).collect();
    }

    pub fn saved(&self) -> ReviewComments {
        let reviews = self.reviews.iter().map(|(key, review)| {
            let comments = review.comments.iter().map(save_comment);
            let draft = review.draft.as_ref();
            let typed = draft.filter(|draft| !draft.input.text.trim().is_empty());
            SavedReview {
                key: key.clone(),
                comments: comments.filter_map(valid).collect(),
                draft: typed.map(save_draft).and_then(valid),
            }
        });
        ReviewComments(
            reviews
                .filter(|review| !review.comments.is_empty() || review.draft.is_some())
                .collect(),
        )
    }
}
