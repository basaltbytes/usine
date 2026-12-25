//! Orders the answers for one task. A task goes by the number of each of its items, so several reads
//! of the same task can run at once and end in another order than they started.

use std::collections::HashMap;
use std::iter::once;

use crate::commands::TaskKey;

/// A repository in lower case, and the number of an issue or a pull request.
type Number = (String, u64);

fn number(key: &TaskKey) -> Number {
    (key.repository.to_ascii_lowercase(), key.number)
}

#[derive(Debug)]
struct Answer {
    read: u64,
    task: TaskKey,
}

#[derive(Default, Debug)]
pub(super) struct TaskOrder {
    started: u64,
    /// The last answer that was taken for each number.
    answers: HashMap<Number, Answer>,
}

impl TaskOrder {
    /// Numbers a read as it starts.
    pub fn start(&mut self) -> u64 {
        self.started += 1;
        self.started
    }

    /// The task that `key` belongs to, as far as an answer told.
    pub fn task_of(&self, key: &TaskKey) -> TaskKey {
        let answer = self.answers.get(&number(key));
        answer.map_or(key, |answer| &answer.task).clone()
    }

    /// Takes the answer to `read` for `task`, which also goes by the numbers `items`. Returns
    /// `false` when a read of that task that started later has been answered already.
    pub fn accept(&mut self, task: &TaskKey, items: &[TaskKey], read: u64) -> bool {
        let numbers: Vec<_> = once(task).chain(items).map(number).collect();
        let overtaken = self.answers.iter().any(|(known, answer)| {
            answer.read > read && (numbers.contains(known) || number(&answer.task) == numbers[0])
        });
        if !overtaken {
            for number in numbers {
                let task = task.clone();
                self.answers.insert(number, Answer { read, task });
            }
        }
        !overtaken
    }
}
