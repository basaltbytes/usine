---
"@usine/core": minor
---

The new `@usine/core/computer` subpath defines a member's computer, the report of its harnesses, and the `Place` where a conversation's turns run. `Conversation` and `Turn` have a `place`, a started turn records where it ran in `ranOn`, and `HarnessSession` records the computer that saved it. A turn can be `Waiting` for a computer that isn't connected, and can fail with `LimitReached`, which carries the reset time of the harness's usage limit. Records from earlier versions read as turns on the instance.
