//! Orders the answers to the reads of one task page. Two reads of a page can run at once when they
//! write the repository in another case, and then end in another order than they started.

use std::collections::HashMap;

use crate::commands::TaskKey;

#[derive(Default, Debug)]
pub(super) struct TaskOrder {
    started: u64,
    /// The last read of each page that was answered, by the repository in lower case and the number.
    answered: HashMap<(String, u64), u64>,
}

impl TaskOrder {
    /// Numbers a read as it starts.
    pub fn start(&mut self) -> u64 {
        self.started += 1;
        self.started
    }

    /// Takes the answer to `read` for `page`. Returns `false` when a read of that page that started
    /// later has been answered already.
    pub fn accept(&mut self, page: &TaskKey, read: u64) -> bool {
        let page = (page.repository.to_ascii_lowercase(), page.number);
        let last = self.answered.entry(page).or_default();
        let newest = read > *last;
        if newest {
            *last = read;
        }
        newest
    }
}
