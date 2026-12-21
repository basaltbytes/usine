use rune_kit::diff::{DiffState, LineRange, LineRef, Side};
use rune_kit::syntax::lang_for_path;

#[derive(Debug, PartialEq)]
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

    pub fn last_line(&self) -> LineRef {
        LineRef::new(self.side, self.to)
    }
}

#[derive(Debug)]
pub struct SelectionProblem {
    pub range: Selection,
    pub message: &'static str,
}

#[derive(Debug, PartialEq)]
pub struct Quote {
    pub range: Selection,
    commit: String,
    text: String,
}

impl Quote {
    pub fn selected(
        diff: &DiffState,
        file: usize,
        range: Selection,
        head: &str,
    ) -> Result<Self, SelectionProblem> {
        if range.to - range.from >= 200 {
            return Err(SelectionProblem {
                range,
                message: "Select 200 lines or fewer.",
            });
        }
        let Some(lines) = (range.from..=range.to)
            .map(|line| diff.line_text(file, LineRef::new(range.side, line)))
            .collect::<Option<Vec<_>>>()
        else {
            return Err(SelectionProblem {
                range,
                message: "Select a range without gaps in the diff.",
            });
        };
        let commit: String = head.chars().take(12).collect();
        if commit.chars().count() != 12 {
            return Err(SelectionProblem {
                range,
                message: "The commit for these lines is unavailable.",
            });
        }
        Ok(Self {
            range,
            commit,
            text: lines.join("\n"),
        })
    }

    pub fn matches(&self, diff: &DiffState, file: usize) -> bool {
        let range = &self.range;
        self.text.split('\n').map(Some).eq((range.from..=range.to)
            .map(|line| diff.line_text(file, LineRef::new(range.side, line))))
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
            self.commit,
            text
        )
    }

    pub fn parse(body: &str) -> Option<(Self, &str)> {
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
            || to - from >= 200
            || commit.chars().count() != 12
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
        Some((
            Self {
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
            question,
        ))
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
        assert!(Quote::parse(&body.replace("lines 2-4", "lines 2-5")).is_none());
        assert_eq!(Quote::parse(&body), Some((quote, question)));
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
        assert_eq!(quote.commit, "abcdef123456");
        assert!(quote.matches(&patch("new"), 0));
        assert!(!quote.matches(&patch("changed"), 0));
    }
}
