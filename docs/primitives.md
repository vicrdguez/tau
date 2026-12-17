# Decisions, events, and conversation names

A decision is a durable request for a human answer. An event is an entry that a client can show in a timeline without knowing which extension wrote it. Extensions create these records in their own commits.

## Decision

The store defines these types in `core/src/store/types.ts`:

```ts
export type DecisionId = `${string}#${number}`;
export type DeviceId = string;
export type AttachmentRef = { id: string; name: string };
export type Annotation = {
	attachments?: AttachmentRef[];
	text: string;
	range?: { start: number; end: number };
};
export type Decision<C extends string = string> = {
	id: DecisionId;
	subject: string;
	title: string;
	basis: EntryId;
	annotationImages?: true;
	choices: readonly [C, ...C[]];
	conversation: ConversationId;
	then: { task: string };
	requestedAt: number;
} & (
	| { status: "open" }
	| {
			status: "answered";
			choice: C;
			annotations: readonly Annotation[];
			by: DeviceId;
			at: number;
			continuation: TaskId;
	  }
	| { status: "superseded" }
	| { status: "withdrawn" }
);
```

A decision ID is local to its store. The subject identifies the work under review. A subject should combine an extension name and key, such as `w2:forecast`. Each new decision for a subject gets an ID of the form `${subject}#${n}`. A subject has at most one open decision.

The basis is an entry whose data includes the `text` for human review. An annotation without a range applies to the whole basis. A range uses UTF-16 code units, as in `text.slice(start, end)`. Its endpoints must be integers with `0 <= start <= end <= text.length`.

The store keeps decisions in documents and indexes the open list by subject. Each open list item holds the decision ID, title, request time, and conversation.

## Request, withdraw, and read

`request(tx, draft)` takes the following draft, defined in `core/src/store/decisions.ts`:

```ts
export type DecisionInput<C extends string> = {
	decision: DecisionId;
	choice: C;
};
export type RequestDraft<
	C extends string,
	S extends { phase: string },
	R,
	H extends object,
> = {
	subject: string;
	title: string;
	basis: TypedEntry<{ text: string }>;
	annotationImages?: true;
	choices: readonly [C, ...C[]];
	conversation: Decision["conversation"];
	then: Task<DecisionInput<NoInfer<C>>, S, R, H>;
	requestedAt: number;
	publication?: DecisionPublication;
};
```

The caller supplies the time and a typed basis from an entry read or append. `request` stores the basis ID rather than its text. A subject must be nonempty and contain neither NUL nor unpaired UTF-16 surrogates. `request` throws `TypeError` for an invalid subject before it changes any documents.

| Open decision for the subject | Result |
| --- | --- |
| None | Opens a decision with a new ID. |
| All draft fields except `requestedAt` match | Returns the open decision with its original time and writes nothing. |
| Any other draft field differs | Marks the open decision superseded and opens a new decision. |

For comparison, `then` means the task's name, `basis` means the entry ID, and `publication` means the canonical value described below. A newly appended basis has a new ID even if its text matches. An identical request after an answer opens another decision.

`request` reads and writes only documents, so it can run before or after table operations in a commit. `withdraw(tx, subject)` marks the open decision withdrawn and clears its slot without creating a task. If the subject has no open decision, `withdraw` does nothing. `decision(tx, id)` returns the decision, or `undefined` if the ID does not exist.

### Publication

Omit `publication` to make an ordinary decision request. The opt-in type is exported from `tau`:

```ts
export type DecisionPublication = {
	document: string;
	number: number;
	body: { start: number; end: number };
	previous: { decision: DecisionId; basis: EntryId } | null;
};
```

`document` is an opaque, project-local identity and must not be blank. `number` is a positive display number, not a lookup key. `body` is a nonempty, half-open span in the exact basis text, in UTF-16 code units. The endpoints must satisfy `0 <= start < end <= text.length`. The text must be well-formed UTF-16, and neither endpoint may split a surrogate pair. Basis IDs and the display number must be positive safe integers. Span endpoints must be safe integers.

`previous` is required. `null` certifies a known first publication. An object must name an existing decision and its exact basis in the same project. The ID must have the `subject#n` form with a positive safe integer suffix and no NUL or unpaired surrogates. If the predecessor has parseable publication fields, `request` also requires the same `document` and a lower `number`. It does not read the predecessor's entry. The publisher selects the immediate predecessor and marks complete top-level Markdown blocks. The store does not infer history or parse Markdown.

Invalid publication throws `TypeError` before any decision writes. `request` keeps only the declared fields without trimming string values. Field order and extra fields do not affect equality, and a start of `-0` is stored as `0`. Adding, removing, or changing the canonical value supersedes an open decision even when the basis ID stays the same. The store saves a copy beside the record in the same commit. Answers, supersession, and withdrawal do not change it. The `Decision` record and [answer rules](#answer) are unchanged.

## Answer

The host calls `answer` for a client with a decision ID, the basis ID, a choice, annotations, and the authenticated device ID. The host supplies the answer time. Refusals are returned values. A storage failure rejects the call and leaves its outcome unknown, so the client can resend the same fields.

The store checks the rows in this order:

| Decision state | Condition | Result |
| --- | --- | --- |
| Missing | Any input | Refuses with `unknown_decision`. |
| Superseded or withdrawn | Any input | Refuses with `not_open` and includes the subject's open decision if one exists. |
| Answered | Basis, choice, or annotations differ | Refuses with `conflict` and includes the answered decision. |
| Answered | Fields match and the continuation is not terminal with a `faulted` outcome | Returns the decision with `repeated: true` and writes nothing. |
| Answered | Fields match, the continuation faulted, and its task is available | Creates a replacement task, stores its ID, and returns the decision with `repeated: true`. |
| Answered | Fields match, the continuation faulted, and its task is unavailable | Refuses with `extension_not_loaded` and writes nothing. |
| Open | Basis differs | Refuses with `stale_basis`. |
| Open | Choice is not offered | Refuses with `unknown_choice`. |
| Open | An annotation range does not fit the basis text | Refuses with `bad_annotation`. |
| Open | An image references a missing or non-PNG snapshot, the decision has not opted in, or the answer exceeds 128 images or 16 MiB total | Refuses with `bad_annotation`. |
| Open | The task is unavailable | Refuses with `extension_not_loaded`. The decision stays open. |
| Open | All checks pass | Records the answer, creates the task, clears the open slot, and returns `repeated: false`. |

A resend matches only if its annotations have the same text, ranges and ordered attachment references (both ID and display name) in the same order. The stored answer keeps the original device and time. A replacement is created only for a `faulted` continuation and starts the task again with the same input.

The store commits the answer and its continuation task together. It stores the task name in the decision and looks up the installed task when the answer arrives. The task belongs to the decision's conversation and runs in the background, so stopping that conversation's agent does not abort it. The task input is `{ decision, choice }`. The `request` type checks the task against the decision's choice type.

The diagram shows how an open decision changes state.

```mermaid
stateDiagram-v2
    [*] --> open: request
    open --> answered: accepted answer
    open --> superseded: request with changed field other than requestedAt
    open --> withdrawn: withdraw
```

## Who can answer

The host invokes `answer` through an authenticated client call, not through an extension function or an agent tool. No package entry exports the real `answer`. A device is a paired client identity whose token authenticates calls. The [protocol reference](protocol.md) describes pairing and tokens.

The answer interface prevents an extension from answering by mistake, but it is not a sandbox. An agent with access to the server's account, store, or device tokens can act outside the extension interface.

## Event

The store defines the event data in `core/src/store/types.ts`:

```ts
export type EventData = {
	text: string;
	at: number;
	conversation?: ConversationId;
};
```

An extension defines an entry kind and calls `emit(tx, kind, data)`. The data includes displayable text and a caller-supplied time. It can also include extension-specific fields. The kind should use the extension's name as a prefix.

`emit` appends the event in the caller's commit, together with the change it describes. Each store has an ownerless conversation for its event log, created when the store opens. `eventLog(tx)` returns the conversation ID. Extensions use pi-durable entry reads to read that conversation.

The core does not emit events for decisions. An extension can emit its own event in the same commit. For host-owned dispatch events, see [dispatch records](protocol.md#dispatch-records).

## Conversation names

A conversation has one optional display name in the conversation-scoped `tau.name` document, `{ text?: string }`. The store keeps the latest value. Forks start unnamed. The event log cannot have a name.

An extension can fill an empty name with `setConversationName(tx, id, text)`. A paired device can replace any name with `rename`. Commit order decides which extension fills an empty name first. An extension cannot overwrite an owner's rename, even if its proposal started earlier.

Owner input must fit on one line of at most 80 Unicode scalars after trimming. Control characters, line and paragraph separators, and unpaired surrogates are invalid even at the ends. Blank input is not a clear. For extension input, the setter replaces unpaired surrogates with U+FFFD, collapses whitespace and control runs to one space, and trims the ends. It shortens longer names to 79 scalars followed by `…`. An empty result writes nothing.

Setting a name is a document operation. It can follow `tx.createConversation` in the same commit, so a role and its name commit or roll back together.

## Commit order

Within a commit, table reads come first, followed by at most one `admit(tx, draft)` and then table writes. `emit`, entry appends, task creation, and conversation creation are table writes. Document reads and writes can occur anywhere in that order. For example, a commit can submit first, append the basis entry, and then call `request`.

## Tests

`fauxAnswer` uses the real answer logic with the fixed device ID `!test`. See [extension tests](extensions.md#test-without-a-server).
