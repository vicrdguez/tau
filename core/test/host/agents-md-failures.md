# AGENTS.md failure cases

- A default conversation's prompt omits the text from its `AGENTS.md` or does not identify the file.
- The prompt includes the section when the agent has no working directory or its directory has no `AGENTS.md`.
- An agent in a worktree receives the parent checkout's file instead of its own, or falls back to the parent when its own file is absent.
- An agent misses `AGENTS.md` added after its conversation was created, or keeps the section after the file is removed.
- A Keel arena seat, judge, or challenger loses the section because its extension list is closed.
- Removing `agents-md` from a project's extension list removes the built-in section from its conversations.
- The host accepts an external extension named `agents-md`, unlike `codemode`.
