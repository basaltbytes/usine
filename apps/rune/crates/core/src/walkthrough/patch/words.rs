#[derive(Clone, Copy)]
struct WordToken<'a> {
    start: usize,
    end: usize,
    text: &'a str,
}

fn tokenize_for_diff(s: &str) -> Vec<WordToken<'_>> {
    let mut tokens = Vec::new();
    let mut iter = s.char_indices().peekable();
    while let Some((start, ch)) = iter.next() {
        let mut end = start + ch.len_utf8();
        if ch.is_alphanumeric() {
            while let Some(&(next_i, next_ch)) = iter.peek() {
                if next_ch.is_alphanumeric() {
                    end = next_i + next_ch.len_utf8();
                    let _ = iter.next();
                } else {
                    break;
                }
            }
        } else if ch.is_whitespace() {
            while let Some(&(next_i, next_ch)) = iter.peek() {
                if next_ch.is_whitespace() {
                    end = next_i + next_ch.len_utf8();
                    let _ = iter.next();
                } else {
                    break;
                }
            }
        }
        tokens.push(WordToken {
            start,
            end,
            text: &s[start..end],
        });
    }
    tokens
}

type HighlightPair = (Vec<(usize, usize)>, Vec<(usize, usize)>);

/// Computes UTF-8 char-boundary-safe inline diff highlight byte ranges `(start, end)` for a pair
/// of removed and added lines.
pub(super) fn compute_word_diff(old: &str, new: &str) -> HighlightPair {
    if old == new || old.is_empty() || new.is_empty() {
        return (Vec::new(), Vec::new());
    }

    let old_tokens = tokenize_for_diff(old);
    let new_tokens = tokenize_for_diff(new);

    let mut prefix = 0;
    while prefix < old_tokens.len()
        && prefix < new_tokens.len()
        && old_tokens[prefix].text == new_tokens[prefix].text
    {
        prefix += 1;
    }

    let mut suffix = 0;
    while suffix + prefix < old_tokens.len()
        && suffix + prefix < new_tokens.len()
        && old_tokens[old_tokens.len() - 1 - suffix].text
            == new_tokens[new_tokens.len() - 1 - suffix].text
    {
        suffix += 1;
    }

    let old_mid = &old_tokens[prefix..old_tokens.len() - suffix];
    let new_mid = &new_tokens[prefix..new_tokens.len() - suffix];

    if old_mid.is_empty() && new_mid.is_empty() {
        return (Vec::new(), Vec::new());
    }

    // Bound DP table size to avoid quadratic slowdown on huge/minified lines.
    const MAX_LCS_TOKENS: usize = 256;
    if old_mid.len() > MAX_LCS_TOKENS || new_mid.len() > MAX_LCS_TOKENS {
        return char_prefix_suffix_diff(old, new);
    }

    let m = old_mid.len();
    let n = new_mid.len();
    let mut dp = vec![vec![0u16; n + 1]; m + 1];
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            dp[i][j] = if old_mid[i].text == new_mid[j].text {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }

    let mut old_matched = vec![false; m];
    let mut new_matched = vec![false; n];
    let mut i = 0;
    let mut j = 0;
    let mut common_mid = 0usize;
    while i < m && j < n {
        if old_mid[i].text == new_mid[j].text {
            old_matched[i] = true;
            new_matched[j] = true;
            common_mid += 1;
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }

    if prefix == 0 && suffix == 0 && common_mid == 0 {
        return char_prefix_suffix_diff(old, new);
    }

    let old_ranges = coalesce_unmatched(old_mid, &old_matched);
    let new_ranges = coalesce_unmatched(new_mid, &new_matched);

    // Refine single-token replacements (e.g. `line15` vs `line16`) to the differing char span
    // only when they share a meaningful prefix/suffix.
    if old_ranges.len() == 1
        && new_ranges.len() == 1
        && old_mid.len() == 1
        && new_mid.len() == 1
    {
        let (os, oe) = old_ranges[0];
        let (ns, ne) = new_ranges[0];
        let (sub_o, sub_n) = char_prefix_suffix_diff(&old[os..oe], &new[ns..ne]);
        if !sub_o.is_empty() || !sub_n.is_empty() {
            return (
                sub_o.into_iter().map(|(s, e)| (os + s, os + e)).collect(),
                sub_n.into_iter().map(|(s, e)| (ns + s, ns + e)).collect(),
            );
        }
    }

    (old_ranges, new_ranges)
}

fn coalesce_unmatched(tokens: &[WordToken<'_>], matched: &[bool]) -> Vec<(usize, usize)> {
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for (tok, &is_match) in tokens.iter().zip(matched.iter()) {
        if is_match {
            continue;
        }
        if let Some(last) = ranges.last_mut()
            && last.1 == tok.start
        {
            last.1 = tok.end;
        } else {
            ranges.push((tok.start, tok.end));
        }
    }
    ranges
}

fn char_prefix_suffix_diff(old: &str, new: &str) -> HighlightPair {
    let old_chars: Vec<(usize, char)> = old.char_indices().collect();
    let new_chars: Vec<(usize, char)> = new.char_indices().collect();

    let mut pre = 0;
    while pre < old_chars.len()
        && pre < new_chars.len()
        && old_chars[pre].1 == new_chars[pre].1
    {
        pre += 1;
    }

    let mut suf = 0;
    while suf + pre < old_chars.len()
        && suf + pre < new_chars.len()
        && old_chars[old_chars.len() - 1 - suf].1 == new_chars[new_chars.len() - 1 - suf].1
    {
        suf += 1;
    }

    // Avoid highlighting two completely unrelated lines end-to-end.
    if pre == 0 && suf == 0 {
        return (Vec::new(), Vec::new());
    }

    let old_start = old_chars.get(pre).map_or(old.len(), |(idx, _)| *idx);
    let old_end = if suf == 0 {
        old.len()
    } else {
        old_chars[old_chars.len() - suf].0
    };

    let new_start = new_chars.get(pre).map_or(new.len(), |(idx, _)| *idx);
    let new_end = if suf == 0 {
        new.len()
    } else {
        new_chars[new_chars.len() - suf].0
    };

    let old_hl = if old_start < old_end {
        vec![(old_start, old_end)]
    } else {
        Vec::new()
    };
    let new_hl = if new_start < new_end {
        vec![(new_start, new_end)]
    } else {
        Vec::new()
    };
    (old_hl, new_hl)
}
