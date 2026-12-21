use rune_kit::diff::{DiffState, LineRange, LineRef, Side};
use rune_kit::syntax::lang_for_path;

#[derive(Debug, PartialEq)]
pub struct Quote {
    pub path: String,
    pub side: Side,
    pub from: u32,
    pub to: u32,
    pub pull: u64,
    pub commit: String,
    text: Result<String, &'static str>,
}

impl Quote {
    pub fn selected(diff: &DiffState, range: LineRange, pull: u64, head: &str) -> Option<Self> {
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
        let text = if to - from >= 200 {
            Err("Select 200 lines or fewer.")
        } else {
            (from..=to)
                .map(|line| diff.line_text(range.file, LineRef::new(side, line)))
                .collect::<Option<Vec<_>>>()
                .map(|lines| lines.join("\n"))
                .ok_or("Select a range without gaps in the diff.")
        };
        Some(Self {
            path: file.path().to_owned(),
            side,
            from,
            to,
            pull,
            commit: head.chars().take(12).collect(),
            text,
        })
    }

    pub fn problem(&self) -> Option<&'static str> {
        self.text.as_ref().err().copied()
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

    pub fn matches(&self, diff: &DiffState, file: usize) -> bool {
        let Ok(text) = &self.text else { return false };
        text.split('\n')
            .map(Some)
            .eq((self.from..=self.to)
                .map(|line| diff.line_text(file, LineRef::new(self.side, line))))
    }

    pub fn message(&self, question: &str) -> Option<String> {
        let text = self.text.as_ref().ok()?;
        let longest = text
            .split(|ch| ch != '`')
            .map(str::len)
            .max()
            .unwrap_or_default();
        let fence = "`".repeat((longest + 1).max(3));
        let language = lang_for_path(&self.path).unwrap_or_default();
        Some(format!(
            "Diff quote: `{}` {} lines {}-{} of #{} at `{}`\n\n{fence}{language}\n{}\n{fence}\n\n{question}",
            self.path,
            self.side_name(),
            self.from,
            self.to,
            self.pull,
            self.commit,
            text
        ))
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
        let (from, to) = (from.parse().ok()?, to.parse().ok()?);
        let (pull, commit) = rest.strip_suffix('`')?.split_once(" at `")?;
        if path.is_empty() || from == 0 || from > to || commit.chars().count() != 12 {
            return None;
        }
        let (opening, rest) = block.split_once('\n')?;
        let fence = opening.trim_end_matches(|c| c != '`');
        if fence.len() < 3 || !fence.bytes().all(|c| c == b'`') {
            return None;
        }
        let (text, question) = rest.split_once(&format!("\n{fence}\n\n"))?;
        Some((
            Self {
                path: path.into(),
                side,
                from,
                to,
                pull: pull.parse().ok()?,
                commit: commit.into(),
                text: Ok(text.into()),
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
        let quote = Quote {
            path: "src/lib.rs".into(),
            side: Side::Old,
            from: 2,
            to: 4,
            pull: 188,
            commit: "abcdef123456".into(),
            text: Ok("first\n```\nlast".into()),
        };
        let question = "What changed?\nWhy?";
        let body = quote.message(question).unwrap();
        assert_eq!(
            body,
            "Diff quote: `src/lib.rs` old lines 2-4 of #188 at `abcdef123456`\n\n````rust\nfirst\n```\nlast\n````\n\nWhat changed?\nWhy?"
        );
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
        let quote = Quote::selected(&patch("new"), range, 188, "abcdef123456789").unwrap();
        assert_eq!(quote.commit, "abcdef123456");
        assert!(quote.matches(&patch("new"), 0));
        assert!(!quote.matches(&patch("changed"), 0));
    }
}
