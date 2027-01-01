//! The length of what scripts have the app show.

/// Puts `text` on one line, with an ellipsis when it has more than `longest` characters.
pub fn one_line(text: &str, longest: usize) -> String {
    let words = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if words.chars().count() <= longest {
        return words;
    }
    let kept: String = words.chars().take(longest - 1).collect();
    format!("{}…", kept.trim_end())
}

/// The first `longest` characters of `text`, or `None` when it has no more than these.
pub fn cut(text: &str, longest: usize) -> Option<&str> {
    let (end, _) = text.char_indices().nth(longest)?;
    text.get(..end)
}
