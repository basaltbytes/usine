---
"@usine/server": minor
---

The web UI chooses where a conversation with the supervisor runs. The message box has a **Runs on** control with **Instance** and your computers by name, and the agent, model, and effort of the chosen computer. A computer that can't run the message says why, such as "Not connected". Each answer says where it ran, such as "Ran on MacBook Pro · Claude Max". A turn that waits for a computer has **Run on the instance** and **Cancel**. A turn that lost its computer has **Try again**, and one that reached a usage limit says when the limit resets and has **Try again** and **Run on the instance**. A conversation stays at its place until you choose another one, also after you remove its computer. **Settings** has a **Supervisor** page, where you rename and remove your computers. A message that you write keeps its text and files while no place can run it. With a connected computer, you can start conversations on an instance that has no supervisor of its own.
