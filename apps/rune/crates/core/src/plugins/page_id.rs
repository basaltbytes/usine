use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::is_script_id;
use crate::config::is_id_like;

/// The full ID of a page that a script adds, such as `ci.runs`, as
/// [`ScriptId::full`](super::ScriptId::full) writes it. The script can lack such a page, or be gone.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct PageId(String);

#[derive(Debug, Error, PartialEq, Eq)]
#[error("{0:?} isn't the full ID of a page")]
pub struct NotAPageId(String);

impl PageId {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The ID of the script.
    pub fn script(&self) -> &str {
        self.parts().0
    }

    /// What the script calls the page.
    pub fn own(&self) -> &str {
        self.parts().1
    }

    fn parts(&self) -> (&str, &str) {
        self.0.split_once('.').unwrap_or((&self.0, ""))
    }
}

impl TryFrom<String> for PageId {
    type Error = NotAPageId;

    fn try_from(text: String) -> Result<Self, NotAPageId> {
        let parts = text.split_once('.');
        let fits = parts.is_some_and(|(script, own)| is_script_id(script) && is_script_id(own));
        if fits && is_id_like(&text) {
            Ok(Self(text))
        } else {
            Err(NotAPageId(text))
        }
    }
}

impl FromStr for PageId {
    type Err = NotAPageId;

    fn from_str(text: &str) -> Result<Self, NotAPageId> {
        text.to_owned().try_into()
    }
}

impl From<PageId> for String {
    fn from(id: PageId) -> Self {
        id.0
    }
}

impl fmt::Display for PageId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a page that no script can have, and one of a script that isn't there which then can't
    /// say so.
    #[test]
    fn only_the_id_that_a_script_can_give_a_page_is_read() {
        let longest = format!("builds.{}", "a".repeat(29));
        for text in ["builds.a", "user.ci-2", &longest] {
            let id: PageId = text.parse().expect(text);
            assert_eq!(format!("{}.{}", id.script(), id.own()), text);
        }
        let too_long = format!("{longest}a");
        for text in [
            "",
            "builds",
            "builds.",
            ".a",
            "Builds.a",
            "builds.A",
            "builds.2",
            "builds.a.b",
            "builds.a/b",
            &too_long,
        ] {
            assert!(text.parse::<PageId>().is_err(), "{text}");
            assert!(
                serde_json::from_value::<PageId>(text.into()).is_err(),
                "{text}"
            );
        }
    }
}
