---
"@usine/server": patch
---

In the desktop app, only the files that `init.js` or a plugin imports count: an error in another file no longer stops the script, and a save of another file, such as `package.json`, no longer restarts it. A plugin that hasn't started reports code that doesn't compile when you save or reload it, with a message, the **Error** state, and a line in its log. The log names a key that `bindKey` gives to a command that doesn't exist. It shows an entry that repeats once, with a count and the time of the last one, leaves out the lines about the app's own code, and describes an unknown name in the same words as the messages.
