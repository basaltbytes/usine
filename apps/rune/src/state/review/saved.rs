//! What the disk keeps of the comments.

use rune::TextEdit;
use rune_kit::diff::Side;
use usine_rune_core::config::{
    self, DiffSide, InvalidQuote, ReviewComments, ReviewKey, SavedComment, SavedDraft, SavedLines,
    SavedQuote, SavedReview, SavedTarget,
};

use super::comments::{CommentState, DiffComment, DiffComments, PullComments};
use super::quote::{Quote, Selection};
use super::send::Batch;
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

fn save_quotes(quotes: &[Quote]) -> Result<Vec<SavedQuote>, InvalidQuote> {
    quotes.iter().map(save_quote).collect()
}

fn save_state(state: &CommentState) -> Result<config::CommentState, InvalidQuote> {
    Ok(match state {
        CommentState::Pending => config::CommentState::Pending,
        CommentState::Sending(quotes) => config::CommentState::Sending(save_quotes(quotes)?),
        CommentState::Failed(error) => config::CommentState::Failed(error.clone()),
        CommentState::Unconfirmed(quotes) => {
            config::CommentState::Unconfirmed(save_quotes(quotes)?)
        }
        CommentState::Sent(at) => config::CommentState::Sent(*at),
    })
}

fn load_state(state: config::CommentState, pull: u64) -> CommentState {
    let load = |quotes: Vec<SavedQuote>| quotes.iter().map(|q| load_quote(q, pull)).collect();
    match state {
        config::CommentState::Pending => CommentState::Pending,
        config::CommentState::Sending(quotes) => CommentState::Sending(load(quotes)),
        config::CommentState::Failed(error) => CommentState::Failed(error),
        config::CommentState::Unconfirmed(quotes) => CommentState::Unconfirmed(load(quotes)),
        config::CommentState::Sent(at) => CommentState::Sent(at),
    }
}

fn save_comment(comment: &DiffComment, state: &CommentState) -> Result<SavedComment, InvalidQuote> {
    Ok(SavedComment {
        id: comment.id,
        destination: comment.destination.clone(),
        quote: save_quote(&comment.quote)?,
        text: comment.text.clone(),
        state: save_state(state)?,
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

fn save_review(
    key: &ReviewKey,
    review: &PullComments,
    batches: &[Batch],
) -> Result<SavedReview, InvalidQuote> {
    let comments = review.comments.iter().map(|comment| {
        let mut batches = batches.iter();
        let undispatched = batches.find_map(|batch| batch.undispatched(key, comment.id));
        save_comment(comment, undispatched.unwrap_or(&comment.state))
    });
    let draft = review.draft.as_ref();
    let typed = draft.filter(|draft| !draft.input.text.trim().is_empty());
    Ok(SavedReview {
        key: key.clone(),
        comments: comments.collect::<Result<_, _>>()?,
        draft: typed.map(save_draft).transpose()?,
    })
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
                state: load_state(saved.state, pull),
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

    /// What the disk keeps. A comment whose message waits for the lookup has its state before the
    /// send. Fails if a quote isn't valid, because the file could then not load, and a file without
    /// it would lose what the operator typed.
    pub fn saved(&self) -> Result<ReviewComments, InvalidQuote> {
        let reviews = self.reviews.iter();
        let reviews = reviews.map(|(key, review)| save_review(key, review, &self.batches));
        let mut reviews = reviews.collect::<Result<Vec<_>, _>>()?;
        reviews.retain(|review| !review.comments.is_empty() || review.draft.is_some());
        Ok(ReviewComments(reviews))
    }
}
