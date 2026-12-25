use rune_kit::diff::{DiffState, LineRange, LineRef, Side};
use rune_kit::syntax::lang_for_path;
use usine_rune_core::config::{LinesProblem, MAX_QUOTED_LINES, SHORT_COMMIT};

#[derive(Clone, Debug, PartialEq)]
pub struct Selection {
    pub path: String,
    pub side: Side,
    pub from: u32,
    pub to: u32,
    pub pull: u64,
}

impl Selection {
    pub fn from_diff(diff: &DiffState, range: LineRange, pull: u64) -> Option<Self> {
        let file = diff.files().get(range.file)?;
        let side = range.start.side;
        let start = range.start.line;
        // Like DiffState::selected_text, project a mixed selection onto the pressed side.
        let end = if side == range.end.side {
            range.end.line
        } else {
            let lines = || file.hunks.iter().flat_map(|h| &h.lines);
            let first = lines().position(|l| l.number(side) == Some(start))?;
            let last = lines().position(|l| l.number(range.end.side) == Some(range.end.line))?;
            let mut numbers = lines()
                .skip(first.min(last))
                .take(first.abs_diff(last) + 1)
                .filter_map(|l| l.number(side));
            if first < last {
                numbers.last()?
            } else {
                numbers.next()?
            }
        };
        let (from, to) = (start.min(end), start.max(end));
        Some(Self {
            path: file.path().to_owned(),
            side,
            from,
            to,
            pull,
        })
    }

    pub fn side_name(&self) -> &'static str {
        match self.side {
            Side::Old => "old",
            Side::New => "new",
        }
    }

    /// The same lines in the diff of `file`.
    pub fn lines_in(&self, file: usize) -> LineRange {
        LineRange {
            file,
            start: LineRef::new(self.side, self.from),
            end: LineRef::new(self.side, self.to),
        }
    }

    pub fn first_line(&self) -> LineRef {
        LineRef::new(self.side, self.from)
    }

    pub fn last_line(&self) -> LineRef {
        LineRef::new(self.side, self.to)
    }
}

/// Selected lines that can't have a comment.
#[derive(Debug)]
pub struct SelectionProblem {
    pub range: Selection,
    pub problem: LinesProblem,
}

impl SelectionProblem {
    pub fn message(&self) -> &'static str {
        match self.problem {
            LinesProblem::TooMany => "Select 200 lines or fewer.",
            LinesProblem::Gap => "Select a range without gaps in the diff.",
            LinesProblem::UnknownCommit => "The commit for these lines is unavailable.",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Quote {
    pub range: Selection,
    /// The whole head commit of the diff, or the short one of a message.
    pub commit: String,
    pub text: String,
}

/// The block that opens a comment in a message: its quote, and where its text starts.
struct Block {
    quote: Quote,
    len: usize,
}

impl Quote {
    pub fn selected(
        diff: &DiffState,
        file: usize,
        range: Selection,
        head: &str,
    ) -> Result<Self, SelectionProblem> {
        if range.to - range.from >= MAX_QUOTED_LINES {
            let problem = LinesProblem::TooMany;
            return Err(SelectionProblem { range, problem });
        }
        let Some(lines) = (range.from..=range.to)
            .map(|line| diff.line_text(file, LineRef::new(range.side, line)))
            .collect::<Option<Vec<_>>>()
        else {
            let problem = LinesProblem::Gap;
            return Err(SelectionProblem { range, problem });
        };
        if head.chars().count() < SHORT_COMMIT {
            let problem = LinesProblem::UnknownCommit;
            return Err(SelectionProblem { range, problem });
        }
        Ok(Self {
            range,
            commit: head.to_owned(),
            text: lines.join("\n"),
        })
    }

    pub fn matches(&self, diff: &DiffState, file: usize) -> bool {
        let range = &self.range;
        self.text.split('\n').map(Some).eq((range.from..=range.to)
            .map(|line| diff.line_text(file, LineRef::new(range.side, line))))
    }

    /// The index of its file, while the diff has these lines at these numbers.
    pub fn file_in(&self, diff: &DiffState) -> Option<usize> {
        let file = diff.file_index(&self.range.path)?;
        self.matches(diff, file).then_some(file)
    }

    /// Finds the quoted lines in `file`: at their numbers, or else in the only place on their
    /// side that has the same text.
    pub fn locate(&self, diff: &DiffState, file: usize) -> Option<Selection> {
        let range = &self.range;
        if self.matches(diff, file) {
            return Some(range.clone());
        }
        let quoted: Vec<_> = self.text.split('\n').collect();
        let hunks = &diff.files().get(file)?.hunks;
        let lines: Vec<_> = hunks
            .iter()
            .flat_map(|hunk| &hunk.lines)
            .filter_map(|line| Some((line.number(range.side)?, line.text.as_str())))
            .collect();
        let mut places =
            lines.windows(quoted.len()).filter(|window| {
                let first = window[0].0;
                window.iter().zip(first..).zip(&quoted).all(
                    |((&(number, text), expected), quoted)| number == expected && text == *quoted,
                )
            });
        let place = places.next()?;
        // Two places leave no way to tell which lines the comment is about.
        if places.next().is_some() {
            return None;
        }
        Some(Selection {
            from: place.first()?.0,
            to: place.last()?.0,
            ..range.clone()
        })
    }

    /// Finds the quoted lines in the file of the same path, as [`Self::locate`] does.
    pub fn place_in(&self, diff: &DiffState) -> Option<(usize, Selection)> {
        let file = diff.file_index(&self.range.path)?;
        Some((file, self.locate(diff, file)?))
    }

    /// Moves to the lines of `diff` that hold the quoted text. Returns whether it has any.
    pub fn follow(&mut self, diff: &DiffState, head: &str) -> bool {
        let Some((_, range)) = self.place_in(diff) else {
            return false;
        };
        self.range = range;
        head.clone_into(&mut self.commit);
        true
    }

    fn short_commit(&self) -> &str {
        let mut ends = self.commit.char_indices().map(|(at, _)| at);
        ends.nth(SHORT_COMMIT)
            .map_or(&self.commit, |end| &self.commit[..end])
    }

    /// Whether both quote the same lines of the same commit, which a message shortens.
    pub fn same_as(&self, other: &Self) -> bool {
        self.range == other.range
            && self.text == other.text
            && self.short_commit() == other.short_commit()
    }

    pub fn message(&self, question: &str) -> String {
        let text = &self.text;
        let longest = text
            .split(|ch| ch != '`')
            .map(str::len)
            .max()
            .unwrap_or_default();
        let fence = "`".repeat((longest + 1).max(3));
        let language = lang_for_path(&self.range.path).unwrap_or_default();
        format!(
            "Diff quote: `{}` {} lines {}-{} of #{} at `{}`\n\n{fence}{language}\n{}\n{fence}\n\n{question}",
            self.range.path,
            self.range.side_name(),
            self.range.from,
            self.range.to,
            self.range.pull,
            self.short_commit(),
            text
        )
    }

    /// Reads the comments of a message. The text of each one runs up to the next whole block, so
    /// a `Diff quote:` that the member typed stays in it.
    pub fn parse_all(body: &str) -> Vec<(Self, &str)> {
        let mut comments = Vec::new();
        let mut block = Self::block(body);
        let mut rest = body;
        while let Some(Block { quote, len }) = block {
            let text = &rest[len..];
            let next = text.match_indices("\n\nDiff quote: `").find_map(|(at, _)| {
                let start = at + 2;
                Some((at, start, Self::block(&text[start..])?))
            });
            match next {
                Some((end, start, following)) => {
                    comments.push((quote, &text[..end]));
                    rest = &text[start..];
                    block = Some(following);
                }
                None => {
                    comments.push((quote, text));
                    block = None;
                }
            }
        }
        comments
    }

    fn block(body: &str) -> Option<Block> {
        let (header, block) = body.strip_prefix("Diff quote: `")?.split_once("\n\n")?;
        let (path, rest) = header.rsplit_once("` ")?;
        let (side, rest) = rest.split_once(" lines ")?;
        let side = match side {
            "old" => Side::Old,
            "new" => Side::New,
            _ => return None,
        };
        let (range, rest) = rest.split_once(" of #")?;
        let (from, to) = range.split_once('-')?;
        let (from, to): (u32, u32) = (from.parse().ok()?, to.parse().ok()?);
        let (pull, commit) = rest.strip_suffix('`')?.split_once(" at `")?;
        if path.is_empty()
            || from == 0
            || from > to
            || to - from >= MAX_QUOTED_LINES
            || commit.chars().count() != SHORT_COMMIT
        {
            return None;
        }
        let (opening, rest) = block.split_once('\n')?;
        let fence = opening.trim_end_matches(|c| c != '`');
        if fence.len() < 3 || !fence.bytes().all(|c| c == b'`') {
            return None;
        }
        let (text, question) = rest.split_once(&format!("\n{fence}\n\n"))?;
        if text.split('\n').count() != (to - from + 1) as usize {
            return None;
        }
        Some(Block {
            quote: Self {
                range: Selection {
                    path: path.into(),
                    side,
                    from,
                    to,
                    pull: pull.parse().ok()?,
                },
                commit: commit.into(),
                text: text.into(),
            },
            len: body.len() - question.len(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune_kit::diff::parse;

    #[test]
    fn embedded_fence_and_multiline_question_round_trip() {
        let diff = DiffState::new(parse(
            "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -2,3 +2,0 @@\n-first\n-```\n-last\n",
        ));
        let range = LineRange {
            file: 0,
            start: LineRef::new(Side::Old, 2),
            end: LineRef::new(Side::Old, 4),
        };
        let selection = Selection::from_diff(&diff, range, 188).unwrap();
        let quote = Quote::selected(&diff, 0, selection, "abcdef123456").unwrap();
        let question = "What changed?\nWhy?";
        let body = quote.message(question);
        assert_eq!(
            body,
            "Diff quote: `src/lib.rs` old lines 2-4 of #188 at `abcdef123456`\n\n````rust\nfirst\n```\nlast\n````\n\nWhat changed?\nWhy?"
        );
        assert!(Quote::parse_all(&body.replace("lines 2-4", "lines 2-5")).is_empty());
        assert_eq!(Quote::parse_all(&body), [(quote, question)]);
    }

    fn quote(path: &str, side: Side, from: u32, lines: &[&str]) -> Quote {
        Quote {
            range: Selection {
                path: path.into(),
                side,
                from,
                to: from + lines.len() as u32 - 1,
                pull: 188,
            },
            commit: "a91f4c82d1b2".into(),
            text: lines.join("\n"),
        }
    }

    /// Catches a note that shows half a comment, or a comment that ends up in the one before it.
    #[test]
    fn comments_that_hold_a_fence_or_the_words_of_a_block_come_back_whole() {
        let first = quote("src/a.rs", Side::New, 12, &["let a = 1;", "let b = 2;"]);
        let second = quote("src/b.rs", Side::Old, 40, &["sort(&mut events);"]);
        let code =
            "Write this:\n\n```rust\nlet a = 1;\n```\n\nDiff quote: `src/b.rs` is what I mean.";
        let header = "Keep this call.\n\nDiff quote: `src/c.rs` new lines 1-2 of #188 at `a91f4c82d1b2`\n\n```rust\none line\n```\n\nis shorter than it says.";
        let body = format!("{}\n\n{}", first.message(code), second.message(header));
        assert_eq!(Quote::parse_all(&body), [(first, code), (second, header)]);
    }

    /// Catches a comment that points at the wrong lines after a push.
    #[test]
    fn a_quote_follows_its_lines_only_to_a_single_place_on_its_side() {
        let diff = |lines: &str| {
            let count = lines.lines().count();
            DiffState::new(parse(&format!(
                "--- a/file\n+++ b/file\n@@ -0,0 +1,{count} @@\n{lines}"
            )))
        };
        let quote = quote("file", Side::New, 1, &["one", "two"]);
        let place = |lines: &str| {
            let place = quote.locate(&diff(lines), 0);
            place.map(|range| (range.from, range.to))
        };
        assert_eq!(place("+one\n+two\n+one\n+two\n"), Some((1, 2)));
        assert_eq!(place("+added\n+one\n+two\n"), Some((2, 3)));
        assert_eq!(place("+one\n+added\n+two\n"), None);
        assert_eq!(place("+added\n+one\n+two\n+one\n+two\n"), None);
    }

    #[test]
    fn reversed_selection_matches_only_the_quoted_side_and_all_its_lines() {
        let patch = |middle: &str| {
            DiffState::new(parse(&format!(
                "--- a/file\n+++ b/file\n@@ -1,3 +1,3 @@\n a\n-b\n+{middle}\n c\n"
            )))
        };
        let range = LineRange {
            file: 0,
            start: LineRef::new(Side::New, 3),
            end: LineRef::new(Side::New, 1),
        };
        let diff = patch("new");
        let selection = Selection::from_diff(&diff, range, 188).unwrap();
        let quote = Quote::selected(&diff, 0, selection, "abcdef123456789").unwrap();
        assert!(quote.matches(&patch("new"), 0));
        assert!(!quote.matches(&patch("changed"), 0));
    }
}
