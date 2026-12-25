//! Orders the replies for one task. The server resolves a pull request to its task, so several
//! reads of the same task can run at once and end in another order than they started.

use std::collections::HashMap;

use crate::commands::TaskKey;

#[derive(Default, Debug)]
pub(super) struct TaskOrder {
    started: u64,
    /// The last started read of each task that has a reply.
    answered: HashMap<TaskKey, u64>,
}

impl TaskOrder {
    /// Numbers a read as it starts.
    pub fn start(&mut self) -> u64 {
        self.started += 1;
        self.started
    }

    /// Takes the reply to `read` for `task`, the name that the server uses. Returns `false` when a
    /// read that started later has replied already.
    pub fn accept(&mut self, task: &TaskKey, read: u64) -> bool {
        let answered = self.answered.entry(task.clone()).or_default();
        let in_order = read >= *answered;
        *answered = read.max(*answered);
        in_order
    }
}
