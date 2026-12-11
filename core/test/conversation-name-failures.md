# Conversation name failure cases

- A second extension replaces a name, or a late proposal undoes an owner's rename. An owner cannot replace an extension's name or their own.
- A failed commit leaks the name or the new role. Naming after a table write fails. A fork inherits the label, or an extension names the event log or a missing conversation.
- Owner validation counts UTF-16 units, trims away forbidden controls, or accepts 81 scalars, C0/C1 controls, line separators, unpaired surrogates or whitespace alone. Refusal must leave the previous name intact.
- Fitting splits a surrogate pair, retains invalid characters, fails to collapse whitespace, changes an already fitted name, or stores an empty result.
- An unnamed row contains an empty or null name. Opening before the first name misses its creation. Another device's rename sends a root replacement instead of a single name op. The applied stream disagrees with a fresh open or loses the name after restart. Timeline changes shape.
- The host omits rename from unknown_call or accepts unknown fields, an unknown project, an unknown conversation or the event log.
- A proposal reads past the opening entries looking for a prompt, so a conversation without one costs a read of its whole history.
- A proposal uses later input, an attachment, a hidden block or more than 2,000 scalars. It ignores the model override or conversation default, requests on blank input, stores a result itself, or hides a storage failure.
- A provider error, unknown model, timeout, abort, truncated or tool-only reply faults a task. A multi-line or quoted response bypasses fitting.
- W1 naming blocks a following input, rolls back handoff, wins against a rename during inference, or repeats after a name is stored. An unnamed designer never retries after a failed request.
- An implementer, reviewer or inheriting child triggers inference. Role names miss the designer's name or the W1 ID fallback, or change after creation.
- Background naming consumes a scripted response meant for the next role in the real-server journey.
