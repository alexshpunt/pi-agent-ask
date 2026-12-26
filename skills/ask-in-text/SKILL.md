---
name: ask-in-text
description: Use in the GUI Circus when your answer to the user contains questions that belong to its text, such as a plan with open points.
---

# Ask in the text

Circus draws a `question` block in your answer as a form. The user answers it in place, and the answers come as the next message of the user. You are in Circus if your shell has the variable `CIRCUS_HOST_ADDRESS`. Elsewhere the block is plain code, so ask in ordinary text there.

````md
The host can keep the drafts for all windows, or each page keeps its own.

```question
Where do we keep the drafts?
- In the host | one place for all windows (recommended)
- In the page | as now
```
````

- The lines above the options are the question. Write one question in each block.
- Give each question its own words. The message with the answers repeats only the question, not its context.
- Write the question and the options as plain text. Markdown works only above the block.
- An option is `- Label | description`. Add `(recommended)` at its end if you recommend it.
- Write `- [ ] Label` for each option when the user can choose several.
- Without options the user types the answer.
- The user can always type an own answer, add pictures, or mark a question as not needed. Do not add options for this.
- Put what the user must know above the block. The user sees the text of your answer up to the question as its context.

End your turn after the answer with the questions. If you need the answer to go on with the same work and have the tool `ask_user`, use the tool.
