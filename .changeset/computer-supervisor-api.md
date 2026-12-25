---
"@usine/api": minor
---

The operator API has a `computer` group that lists, renames, removes, and checks the calling member's computers, and a `computer` change notice. Messages accept `place`, turns have `place` and `ranOn`, and `moveTurnToInstance` moves a turn that waits for a computer to the instance. The turn state `Waiting`, the turn failure `LimitReached`, and the errors `conversation.computer_not_found`, `conversation.computer_not_connected`, and `conversation.turn_not_waiting` are new, and `access.denied` has the new reason `full_access_required`. `@usine/api/computer/link` defines the messages of the connection between a computer and the instance.
