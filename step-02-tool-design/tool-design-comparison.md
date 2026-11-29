# A bad tool and a good one

The same job, saving a note about a customer account, designed two ways. The bad version is in `src/examples/bad-create-note.ts` and is never registered on the server. The good version is `create_note` in `src/index.ts`, with its schema in `src/notes.ts`.

| | Bad: `save` | Good: `create_note` |
| --- | --- | --- |
| Name | `save`: save what? It could be a file, a setting or an order. | `create_note`: a verb and a noun, in the same family as `list_notes`, `get_note` and `delete_note`. |
| Description | None, so the model guesses from the name alone. | Says when to use it ("after a call, a meeting or an order", "note, log, record or remember") and what it never does ("never changes an existing one"). |
| Input schema | One field, `data`, that accepts any value: `42`, `null`, an object. | `account` (1 to 100 characters), `text` (1 to 2,000), optional `tags` from a fixed list of seven, at most five. Each field says what goes in it, with an example. |
| Bad input | Saved as-is; the problem shows up later, if ever. | Refused straight away, with a message the model can act on: "Write what happened or what to remember." |
| Annotations | None, so the host can't tell it writes data. | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`: it adds data, it doesn't destroy any, and calling it twice saves two notes. |
| Result | `ok {...}`, text the model has to parse. | A short sentence for the reader, plus structured content (`id`, `account`, `text`, `tags`, `createdAt`) that matches a declared output schema. |

## Why the good one gets called correctly more often

- **The model chooses tools by reading them.** With four notes tools named and described the same way, "log that Ali wants a price list" maps to `create_note`, and "what do we know about Karachi Foods?" maps to `list_notes`. A tool called `save` with no description competes with every other tool that might save something.
- **A tight schema is a guardrail.** The model learns the shape of a good call from the schema itself: which fields exist, which are required, and what values are allowed. A call that would have saved nonsense fails at once, with a message that says how to fix it, so the next attempt is right.
- **Annotations tell the host what's at stake.** Claude and ChatGPT can run read-only tools freely and ask the user before a destructive one, such as `delete_note`. Without annotations, the host has to treat every tool as risky, or none.
- **Structured results feed the next step.** `create_note` returns the new note's `id`, which the model can pass straight to `get_note` or `delete_note` without parsing text.

The tests prove the schema difference: the bad schema accepts `{ data: 42 }`, `{ data: null }` and any object, while `create_note`'s schema refuses `{}` and `{ data: 42 }` and accepts `{ account: "Karachi Foods", text: "Called Ali." }` (`test/server.test.ts`, "a loose schema lets nonsense through").
