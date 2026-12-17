# Client protocol

Tau exposes its [host calls](host.md) over HTTP. A client sends JSON calls and reads JSON replies or server-sent event streams.

## HTTP calls

By default, the server listens on `127.0.0.1` at port `6283`. A call uses `POST /v1/<call>` with a JSON object and `Content-Type: application/json`. The request body limit is 1 MiB except for `putAttachment`, which accepts up to 24 MiB after authentication. Calls authenticate with `Authorization: Bearer <token>` using a device token. Pairing is the exception and needs no token.

The server accepts loopback Host names and configured additional Host names. If an `Origin` header is present, its hostname must also be allowed. The server sends no CORS headers. A device on another machine needs an encrypted proxy or tunnel to the loopback listener. The proxy's Host name must be allowed when needed. See [server options](host.md#run-the-server).

JSON replies have `Content-Type: application/json`, `Cache-Control: no-store`, and `Tau-Protocol: 1`. A reply has one of these bodies.

| Body | HTTP status | Meaning |
| --- | --- | --- |
| `{ "result": ... }` | 200 | The call returned a result. |
| `{ "refused": { "code": ..., "message": ..., ... } }` | 400, 401, 404, 409, 413, or 503 | The call was refused. Other fields can give details. |
| `{ "unknown": { "code": "storage_failed", "message": ... } }` | 500 | The outcome is unknown. |

For large successful `conversations` and `models` replies, Tau can send `Content-Encoding: gzip`. The request must explicitly accept `gzip` in `Accept-Encoding`, for example `Accept-Encoding: gzip`. Neither `gzip;q=0` nor a wildcard alone opts in. Large replies from these calls carry `Vary: Accept-Encoding` whether compressed or not, and still use `Cache-Control: no-store`. Tau does not compress small replies, refusals, other calls, or event streams.

The body determines the outcome. A missing, unreadable, or unrecognized body leaves the outcome unknown regardless of HTTP status. The `code` field identifies a refusal, while `message` is for a person. A retry needs care because `create` can create a second conversation and `stop` can stop a newer run.

Every refusal has string `code` and `message` fields. The table lists all additional fields. `errors` is an array of `{ path: string, keyword: string, message: string }`. Each `path` is a JSON pointer, with `""` for the root.

| Refusal code | HTTP status | Meaning and additional fields |
| --- | --- | --- |
| `bad_request` | 400 | The JSON or call body is invalid. `errors` gives validation details. |
| `bad_cursor` | 400 | The cursor does not fit the call or query. |
| `unauthorized` | 401 | The Host, Origin, token, or pairing code is not accepted. |
| `unknown_call` | 404 | No call matches. `calls: string[]` lists the host calls. |
| `unknown_project` | 404 | The project is not open. |
| `unknown_conversation` | 404 | The conversation does not exist at the given project or server chat address. |
| `unknown_decision` | 404 | The decision does not exist in the project. |
| `unknown_trace` | 404 | The trace does not exist in the project. |
| `conflict` | 409 | A binding conflict carries `project: ProjectView`. An answer conflict carries `decision: Decision` with status `answered`. |
| `not_open` | 409 | The decision is not open. `open?: Decision` identifies a current open decision when present. |
| `stale_basis` | 409 | The answer uses an old basis. |
| `unknown_choice` | 409 | The choice is not offered. |
| `bad_annotation` | 409 | An annotation is invalid. |
| `extension_not_loaded` | 409 | The project or server lacks the extension code. |
| `bad_options` | 409 | The options patch is invalid or the extension has no options. `errors` gives validation details. |
| `options_invalid` | 409 | Workflow options are incomplete or invalid. `errors` gives validation details. |
| `not_a_workflow` | 409 | The project has no extension by that name, or the extension is not a workflow. |
| `unknown_model` | 409 | The server has no such model, or new work in `@tau` needs a model set or restored. |
| `image_unsupported` | 409 | The conversation's current model does not accept image input or is not in the server's catalog. |
| `busy` | 409 | The conversation is busy or the server is stopping. |
| `idle` | 409 | Input requiring a running conversation found none. |
| `event_log` | 409 | A call tried to change the event log. |
| `telemetry_unavailable` | 409 | The project opened without telemetry. |
| `too_large` | 413 | The request body or the decoded attachment bytes exceed the call's limit. |
| `model_refresh_failed` | 503 | `models` with `refresh: true` could not complete. Clients can retry. The refusal omits provider error details. |

## Transcript

The following exchange binds a project with `webkit` and `w1` installed. The token is a placeholder for a paired device's token.

```http
POST /v1/bind HTTP/1.1
Authorization: Bearer <token>
Content-Type: application/json

{"project":"p","workdir":"/home/owner/src/export","extensions":["webkit","w1"]}
```

```http
HTTP/1.1 200 OK
Content-Type: application/json
Cache-Control: no-store
Tau-Protocol: 1

{"result":{"project":{"project":"p","workdir":"/home/owner/src/export","extensions":["webkit","w1"],"missing":[]},"repeated":false}}
```

Repeating that request returns the same project with `repeated` set to `true`. A later `POST /v1/projects` with body `{}` returns the open projects under `result.items`.

## Decision publications

`POST /v1/decision` takes `{project, decision}`. A successful reply is `{result: {decision, text, then?, publication?}}`. `then` is the continuation state when available. Only this detail reply carries [`publication`](primitives.md#publication), beside the exact basis `text`, not inside `decision`. The inbox, answer request, and answer reply do not change. Old clients can ignore the optional field.

A publication describes only the project in the request and the decision ID, basis ID, and exact text in the reply. Use `text.slice(start, end)` on the decoded original string. Do not trim, normalize Unicode, or convert line endings. To convert either endpoint to a UTF-8 byte offset, count the UTF-8 bytes in `text.slice(0, endpoint)` after checking the endpoint does not split a surrogate pair.

Example JSON replies for project `p`:

- [Colour review 1](examples/colour-review-1.json), read with `{"project":"p","decision":"keel:42:design#1"}`.
- [Colour review 2](examples/colour-review-2.json), read with `{"project":"p","decision":"keel:42:design#2"}`.

The [captured legacy reply](examples/colour-review-legacy.json) has no `publication` field.

Review 2's body is `[154,206)` in UTF-16 code units and `[155,209)` in UTF-8 bytes. The `·` in the title takes one UTF-16 code unit and two bytes. `🌳` takes two code units and four bytes. CRLF counts as two in both. A note on `Blue.` sends `{"start":186,"end":191}` against basis `88`, not the byte range `[189,194)` or a body-relative range. Notes and answers address the whole basis.

To use a publication for history, check all four required fields and validate the body span against the exact, unclipped text. Reject a span that cuts a top-level Markdown block. Check that `previous` is present before decoding its value: only explicit `null` certifies the first publication. If `previous` is an object, read its decision on demand in the same project. Require the returned decision ID and basis to match the link, valid publication evidence on that reply, the same `document`, and a strictly lower `number`. For review 2, this means reading review 1 and matching basis `72`. Do not derive a link from a number, subject, title, or text. Status and continuation state can change without changing the published text or link.

If no pair qualifies, show the ordinary decision. An old server, absent or malformed evidence, or a wrong or unavailable predecessor can all prevent a comparison. When walking further back, stop at the last verified pair. Never skip a gap. History does not affect whether the current decision can be answered.

## Server chat

Call `serverChat {}` with a paired-device token to get the permanent `@tau` address and summary without opening a stream. There is no project, workflow, or model prerequisite for looking up the chat.

```ts
type ServerChat = {
	project: "@tau";
	conversation: number;
	modelStatus: "unset" | "ready" | "unavailable";
	model?: string; // provider/modelId
	thinkingLevel?: string;
	state: "idle" | "running" | "failed";
	runFailureReason?: string;
	contextUsage?: {
		windowTokens: number;
		usedTokens?: number;
		estimated?: boolean;
	};
};
```

Use the returned `{project, conversation}` with `open`, `history`, text-only `input`, `continue`, `stop`, and `setModel`. These calls use the same streams, windows, history pages, and request-ID rules as project conversations. `input` at this address does not accept an `image` or `attachments` field. All other calls with a project field reject `"@tau"` as `bad_request`; a different conversation ID at `"@tau"` returns `unknown_conversation`. `projects`, `inbox`, and `projectActivity` do not include the chat.

The model setting belongs to this conversation and is shared by all paired devices. Use the regular model catalogue and `setModel`; a change takes effect on the next model request. The fields follow the [conversation summary rules](host.md#conversation-summaries). Use the returned settings for this address, not the client's defaults for new project conversations. `unset` means no model has been assigned. `ready` means the assigned model exists in the current registry, not that the provider has been contacted. `unavailable` keeps the saved assignment visible when it is no longer in the registry. Both states keep the chat readable and refuse new `input` and `continue` requests with `unknown_model`. Retries of already admitted requests still return the original submission. Tau does not choose a replacement model.

The ID and transcript survive compaction and restart. Earlier entries remain accessible through `history`. See [server chat permissions](host.md#server-chat) and [backup](host.md#data-and-backup).

## Request IDs and cursors

`input` and `continue` require a nonempty `requestId` with no NUL or unpaired UTF-16 surrogate. The host prefixes it with `client:<device>:` before submission. A resend in the same conversation from the same device with the same ID returns the first submission. A retry uses the same body. Each device has its own ID namespace.

A page's `next` is an opaque cursor. The client supplies it as `cursor` to the same call and project. A history cursor also carries its conversation, query bounds, order, and entry representation. The representation must match on every page. Repeat `entryView: "compact"` with a compact cursor. Omit it with a full-history cursor. Either mismatch returns `bad_cursor`. A traces cursor carries its filters. Any supplied filters or bounds must match the saved ones. A cursor records its position rather than naming server memory, so it remains usable after a restart. History defaults to descending order. `minEntryId` and `maxEntryId` are inclusive.

## Project attachments

A client discovers `putAttachment` and `getAttachment` in `refused.calls` on an authenticated `unknown_call` response. An upload sends `{project,mimeType,data}`. The host checks the canonical standard base64 and returns `{id}`. Each decoded file can contain at most 16 MiB. Repeating the upload in the same project returns the same ID.

An ID is the lowercase SHA-256 digest of the original bytes followed by one of these suffixes:

| Suffix | Media type | Content |
| --- | --- | --- |
| `.png` | `image/png` | A static PNG of at most 16,777,216 pixels. |
| `.txt` | `text/plain` | UTF-8 without NUL bytes. |
| `.bin` | `application/octet-stream` | Other bytes. |

A file with the PNG signature must decode as a static PNG. Its client cannot relabel it as binary. `getAttachment {project,id}` returns `{mimeType,data}` from that project only. A malformed ID or a missing file returns `bad_request`.

An `input` can include an ordered `attachments: [{id,name}, ...]` array. The display name may include folder components separated by slashes. Absolute paths, drive prefixes, empty components, `.`, `..`, backslashes, and control characters are invalid. Tau never opens a path supplied as a display name. A submission accepts at most 128 files and 16 MiB of decoded bytes in total, including any inline image. Repeated references count each time. A missing reference or an unsupported image prevents the entire submission.

Tau sends the prompt first, followed by the inline image if present, then the named attachments in order. The model receives original PNG bytes in image blocks, UTF-8 text in text blocks, and the immutable host file location for binary attachments. Each attachment includes its display name. An input retry uses the original conversation, request ID, and references.

A decision with `annotationImages: true` accepts PNG references in each note's `annotations[].attachments`. The ordered `{id,name}` references stay with that note. The 128-file and 16 MiB limits apply across all notes in one answer. A document uses `![alt](attachment:<id>)` for captured images. Clients resolve only the `attachment:` scheme against the current project. Other Markdown destinations do not trigger file or network reads.

## PNG input

A client can include one optional `image` object on an `input` call. The object has exactly two fields:

```ts
type InputImage = { mimeType: "image/png"; data: string };
```

Send the original PNG bytes as standard base64 with padding where required. Do not send a data URL or a path. Tau accepts static PNGs up to 16,777,216 pixels. The entire JSON body, including text and base64, must still fit the 1 MiB request limit. An invalid image returns `bad_request`.

The `models` reply omits `imageInput` if the model or server does not support image input. Use `imageInput: true` to discover support. Tau checks the conversation's current model again at admission and refuses unsupported image input rather than submitting the text alone. The existing `text`, `requestId`, `whenBusy`, and `whenIdle` fields keep their meanings.

Once placed, the `pi.user` entry's `model` array contains a user message with a text block followed by an image block. The image block has `type: "image"`, `mimeType: "image/png"`, and the original base64 `data`. Both `open` and `history` can return that entry to paired devices. A [compact read](#compact-entry-reads) may defer the body. A text-only input still has string content.

## Streams

`open`, `inbox`, `timeline`, and `projectActivity` return `Content-Type: text/event-stream`, `Cache-Control: no-store`, and `Tau-Protocol: 1`. A refusal before the stream starts is a JSON reply. Each data frame is `data: ` followed by a JSON object and a blank line. The first frame replaces the entire value.

```text
data: {"ops":[["r",<value>]]}

```

Later `ops` frames carry Chord operations in the order the client applies them.

| Operation | Effect |
| --- | --- |
| `["r", value]` | Replace the whole value. |
| `["s", path, value]` | Set the key or array index at the path. |
| `["d", path]` | Delete the key or remove the array item. |
| `["a", path, text]` | Append text to a string. |
| `["t", path, n]` | Remove the first `n` UTF-16 code units of a string. |
| `["p", path, index, remove, items]` | Splice an array. |
| `["m", path, order]` | Reorder an array so `new[i] = old[order[i]]`. |

A path is an array of keys and indexes. Reject `__proto__`, `constructor`, and `prototype` as path segments when applying operations to JavaScript objects.

An end frame has the form `data: {"end":{"reason":"stopping"}}`, followed by a blank line. The reasons are `stopping`, `revoked`, and `failed`. A cut connection can have no end frame. After 15 seconds without a frame, the server writes the comment `:\n\n`. A client that receives nothing for 45 seconds must reconnect and open the watch again. The server cuts a response that does not drain for 60 seconds. While a write waits, the watch can fold changes. The server waits for a blocked first frame to drain before sending more. If a client disconnects during attachment, the server detaches the watch when it arrives.

`inbox` maps each project name to its open decisions by subject. The first frame covers all projects in its snapshot. A project bound during the watch appears in that snapshot or in a later operation. A failed project watch ends the inbox stream.

Closing a stream detaches the client, not the durable work. After a lost stream, reconnect for a fresh snapshot.

### Conversation windows

By default, `open` returns a pi-durable `ConversationView` with current documents and an optional top-level `name`. The opt-in [compact view](#compact-entry-reads) changes only the representation of `entries`. An unnamed conversation omits `name`. A rename sends `["s", ["name"], text]`, even if the conversation was unnamed at open. The entries form a window in ascending ID order, not the complete transcript.

With neither `initialEntryLimit` nor `after`, the first frame includes up to the newest 50 entries. Only `open` accepts `initialEntryLimit`, an integer from 0 to 100. It sets the first frame's entry limit without changing the documents or name. For example, these `POST /v1/open` bodies request live state alone or live state with up to six recent entries:

```json
{"project":"p","conversation":123,"initialEntryLimit":0}
```

```json
{"project":"p","conversation":123,"initialEntryLimit":6}
```

A successful stream confirms support. Older v1 servers can reject `initialEntryLimit` as an unknown field. If an otherwise valid request gets `bad_request` for that unknown field, retry without it. Do not use an invented `after` ID as a substitute.

`after` is an exclusive resume boundary and cannot be combined with `initialEntryLimit`. If at most 100 entries follow `after`, the first frame includes them all. If more follow it, the first frame includes only the newest 50. Later frames follow the same rule for every open: append new entries and trim back to the newest 50 when the window would exceed 100.

`before`, when present, is the ID of the actual visible entry just before the window, not the first entry ID minus one. In a live-only first frame it is the newest visible entry, if any. It can move forward as older entries drop out of the live window.

#### Page back while watching

Save the **first** frame's `before` separately from the live window. If it is absent, there is no earlier history to fetch. Otherwise, use it as the inclusive `maxEntryId` in a bounded `POST /v1/history` request. For example, if the first `before` is `417`:

```json
{"project":"p","conversation":123,"maxEntryId":417,"order":"descending","limit":20}
```

Follow the page's `next` as `cursor` until it is absent. Keep the same conversation, bounds, and order. Continue applying stream operations to the live window while pages arrive. Merge entries from both into a separate transcript keyed by ID, displayed in ascending ID order. A stream trim does not delete entries from that transcript.

#### Recover gaps and reconnect

Track the newest entry held without a gap in the live transcript, separately from any older history still paging in. Do not advance that checkpoint past an unfilled gap just because a newer ID arrived. Entry IDs need not be consecutive. Reconnect with `after` set to this checkpoint, without `initialEntryLimit`.

If the current stream's `before` is newer than the checkpoint, fetch the missing range with `history`. Use inclusive bounds `minEntryId: checkpoint + 1` and `maxEntryId: before`. Capture that upper bound for the cursor pages. Merge by ID, then check the latest `before` for further gaps. The same procedure covers a reconnect that falls back to 50 entries after a gap of more than 100. The moving `before` is for gap recovery, not a replacement for the first frame's paging boundary.

If a live-only open has no held entry yet, its `before` is not a resume checkpoint. For a reconnect with no checkpoint, omit `after`. If you reopen live-only, save the new first `before` too. With no held entry to bound a gap from below, page through `history` up to the relevant `before` without `minEntryId`. Merge with any earlier pages and live entries by ID.

`timeline` watches the event log with the same default window, `after`, and gap rules, but without `initialEntryLimit`, `entryView`, or a top-level `name`. Use the log's conversation ID with `open` or `history` to read it in compact form.

### Compact entry reads

Only `open` and `history` accept `entryView: "compact"`. Omit it for the existing v1 shapes and limits. It works with project conversations, the event log through those two calls, and [`@tau`](#server-chat). This `POST /v1/open` body requests live documents and up to 50 recent positions:

```json
{"project":"p","conversation":123,"initialEntryLimit":50,"entryView":"compact"}
```

The `open` window and resume rules still apply, including live-only opens with `initialEntryLimit: 0`. Compact `history` defaults to 50 positions and caps larger requested limits at 100. Full history keeps its existing limits.

Pi selects visible positions, then considers their bodies newest first against a budget of 65,536 stored bytes per live window or page. A body that does not fit leaves a deferred slot without spending the remaining budget. Slots stay in the requested order. The budget does not cap JSON or SSE bytes, live documents, or later full reads. It does not guarantee that the latest answer fits.

`open.entries` and `history`'s `result.items` carry slots instead of plain records. A full slot wraps the whole unmodified `EntryRecord`. A deferred slot carries the entry ID, origin conversation, and byte length of the stored JSON record. It is not a partial record. For example:

```json
{"type":"deferred","id":417,"conversationId":91,"storedBytes":1400030}
```

To expand entry 417 while viewing conversation 123, call ordinary `POST /v1/history` with both bounds set to that ID and omit `entryView`:

```json
{"project":"p","conversation":123,"minEntryId":417,"maxEntryId":417}
```

Use the viewed conversation, not origin 91. The server checks visibility in the viewed conversation and returns the exact record if visible. If the read fails or returns no item, keep the deferred slot available to retry.

Apply SSE operations to the wire window, including appends, trims, and folded replacements. The server can reselect which slots carry full bodies as the live window changes. Keep a separate held transcript keyed by viewed address and entry ID. Merge live slots, history pages, and expansions into it. A full record always wins over a deferred slot, regardless of arrival order, and a trim or folded replacement does not erase held entries.

A deferred slot counts as a held position for the contiguous `after` checkpoint, but `before` alone does not. Keep applying live operations while filling gaps. Repeat `entryView: "compact"` on every compact cursor page and reconnect that uses compact mode.

Older servers reject the field rather than silently returning full records. If an otherwise valid request returns HTTP 400 with `refused.code: "bad_request"` and an `errors` item with `path: "/entryView"` and `keyword: "additionalProperties"` (`message: "unknown field"`), retry once without `entryView`. Match on code, path, and keyword rather than message text. Do not use a compact cursor in that retry. To switch modes mid-pagination, start the full query again with its bounds and order. Other errors, including `bad_cursor`, do not indicate lack of compact support.

### Project activity

`POST /v1/projectActivity` with `{}` opens a paired-device stream subject to the same authentication, Host and Origin checks, and revocation as other streams. Look for `projectActivity` in `refused.calls` on an authenticated `unknown_call` response, or try the call directly. If the server returns `unknown_call`, use the existing calls and polling. There is no new protocol version or capability handshake.

The first frame replaces the state with `{ epoch: string, stamps: Record<string, string> }` using the same keys as `projects`, excluding `@tau`. Later frames normally set `["stamps", project]` for each changed project. For example, after a change in `q`:

```text
data: {"ops":[["r",{"epoch":"e1","stamps":{"p":"s1","q":"s2"}}]]}

data: {"ops":[["s",["stamps","q"],"s3"]]}

```

The server replaces the entire stamps map with one `["s", ["stamps"], updatedMap]` operation only when the batch changes a project named `constructor` or `prototype`. Both are legal project names, but the [stream path rules](#streams) reject them as JavaScript path segments.

Compare epochs and stamps for equality only. Within an epoch, compare each project's stamp before and after applying the frame. Do not use the operation count to decide what to refresh. A restart changes the epoch. Commits, new bindings, extension selection, applied reloads, and model catalog changes can invalidate results. The host tracks changes even without subscribers and coalesces bursts. Stamps are not a count or an event log. Use the selected conversation's open stream for live text, `inbox` for global decisions, and `projects` for the directory, including details of a new binding.

Open a known conversation without waiting for discovery, and watch detailed timelines only for projects in view. For complete global running and failure counts, read all required `conversations` and `faults` pages in a bounded background pass that gives foreground requests priority. Until the required reads succeed, the missing status is unknown, not zero.

After a change, refresh the affected project from the authoritative calls without polling unchanged projects. Keep at most one refresh per project in flight. If the stamp changes during paging, leave the result stale and queue one follow-up. A result is fresh only after all required reads succeed under a still-matching epoch and stamp.

On stream failure, mark freshness unknown. After reconnect, reuse only complete results whose epoch and stamps match the new snapshot. A new epoch needs a new pass for complete global status. Without activity support, keep the existing reads and polling; the absence of this stream says nothing about whether a project changed.

## Devices and administration

A token has the form `tau.<device>.<secret>`. The device name matches `^[a-z][a-z0-9-]{0,31}$`. The secret is 32 random bytes encoded in base64url. The server stores the secret's SHA-256 hash and the pairing and revocation times in `~/.tau/devices.json`. It does not store the token itself.

The owner issues a pairing code through the local admin socket and gives it to the client. `POST /v1/pair` exchanges `{ "code": "<code>" }` for `{ "result": { "device": ..., "token": ... } }`. A code works once and expires after ten minutes. Five wrong or expired codes in succession clear pending codes. The server ignores case, spaces, and hyphens in codes.

If the pairing reply is lost, the token cannot be retrieved. The code is consumed and the device name remains used even after revocation, so pairing again requires another name.

The owner-only Unix socket is `~/.tau/admin.sock`. The `tau device pair`, `tau device revoke`, and `tau device list` commands use it, as does `tau extension reload`. Revocation ends that device's streams with `revoked` and rejects later requests. A request already past authentication can finish. Client calls do not load code. An extension or shell running as the server's OS user can access the socket and store, so the socket is not a boundary against that user.

The sequence shows a successful pairing and a later authenticated call.

```mermaid
sequenceDiagram
    actor Owner
    participant Command as tau command
    participant Server as Tau server
    participant Client
    Owner->>Command: tau device pair NAME
    Command->>Server: Request code via ~/.tau/admin.sock
    Server-->>Command: Pairing code
    Command-->>Owner: Pairing code
    Owner->>Client: Share pairing code
    Client->>Server: POST /v1/pair with code
    Server-->>Client: Device and token
    Client->>Server: Later call with Authorization: Bearer token
```

## Versions and owned shapes

The path and reply header identify protocol version 1. Clients ignore fields they do not know and display unknown refusal codes as refusals. The server rejects unknown request fields with `bad_request`.

Tau uses pi-durable 1.10.0. Times are Unix epoch milliseconds unless a field states otherwise. Conversation, entry, task, and submission IDs are numbers scoped to their store: the addressed project or the separate server chat store. A decision ID is a string of the form `subject#n`. The [decision and event reference](primitives.md) defines `Decision` and `OpenDecisions`. The [host reference](host.md#calls) defines `ProjectView`.

The following shapes are the JSON records sent by the host. JSON values can be objects, arrays, strings, numbers, booleans, or null.

```ts
type JsonValue =
	null
	| boolean
	| number
	| string
	| JsonValue[]
	| { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };
type ConversationRecord = {
	id: number;
	parent?: { conversationId: number; at: number };
	owner?: { conversationId: number; taskId: number };
};
type ContextEdit =
	| { target: number; action: "omit" }
	| { target: number; action: "replace"; messages: Message[] };
type EntryRecord = {
	id: number;
	conversationId: number;
	kind: string;
	model?: Message[];
	data?: JsonValue;
	head?: number;
	edits?: ContextEdit[];
	byTaskId?: number;
};
type ConversationView = {
	conversation: ConversationRecord;
	entries: EntryRecord[];
	before?: number;
	docs: Record<string, JsonObject>;
};
type OpenDecisions = Record<string, {
	id: string;
	title: string;
	requestedAt: number;
	conversation: number;
}>;
```

By default, `history` returns `EntryRecord` items and `open` streams `ConversationView & { name?: string }`. With [`entryView: "compact"`](#compact-entry-reads), those calls use `EntrySlot` in place of each `EntryRecord` in the array. `timeline` always streams the plain `ConversationView`. `inbox` streams `Record<string, OpenDecisions>`, keyed by project name.

```ts
type EntrySlot =
	| { type: "full"; entry: EntryRecord }
	| { type: "deferred"; id: number; conversationId: number; storedBytes: number };
```

Extensions define their own entry kinds and `data`. Built-in entry kinds include `pi.user`, `pi.assistant`, `pi.system`, `pi.tool-result`, `pi.reset`, and `pi.compaction`.

The `input` and `continue` results contain a submission. `requestId`, when present, is the prefixed ID stored by the host. The `trace` field is optional telemetry context.

```ts
type SubmissionBase = {
	id: number;
	conversationId: number;
	requestId?: string;
	notify?: { taskId: number; key: string };
	trace?: Record<string, string>
};
type SubmissionRecord = SubmissionBase & (
	| { type: "input"; status: "queued" }
	| { type: "input"; status: "placed"; entry: number }
	| {
		type: "input";
		status: "done";
		entry: number;
		answer: number
	}
	| {
		type: "input";
		status: "unanswered";
		entry?: number;
		reason: string;
		detail?: JsonValue
	}
	| { type: "continue"; status: "placed" }
	| { type: "continue"; status: "done"; answer: number }
	| {
		type: "continue";
		status: "unanswered";
		reason: string;
		detail?: JsonValue
	}
	| { type: "write"; status: "queued" }
	| { type: "write"; status: "done"; entry: number }
	| {
		type: "write";
		status: "unanswered";
		reason: string;
		detail?: JsonValue
	}
);
```

When present, `decision.result.then` has the following task state. Failed or faulted work has a message in `outcome.error.message`.

```ts
type TaskOutcome =
	| { status: "completed"; result: JsonValue }
	| { status: "failed"; error: { message: string; detail?: JsonValue }; result?: JsonValue }
	| { status: "aborted"; reason?: string; result?: JsonValue }
	| { status: "orphaned"; reason: string }
	| { status: "faulted"; error: { message: string; detail?: JsonValue } };
type WakeReason =
	| { reason: "time" | "expired" }
	| { reason: "signal"; signal: string; key: string }
	| { reason: "tasks"; ended: number[] };
type TaskState =
	| { status: "pending" | "running"; checkpoint: JsonValue; wake?: WakeReason }
	| {
		status: "waiting";
		checkpoint: JsonValue;
		on: number[];
		policy: "failFast" | "allSettled" | "any"
	}
	| {
		status: "sleeping";
		checkpoint: JsonValue;
		until?: number;
		signals?: { signal: string; key: string }[]
	}
	| { status: "completing" | "terminal"; outcome: TaskOutcome };
```

A sleeping task waits for a deadline, a signal, or whichever arrives first if it has both. A signal-only sleep has no `until`.

### Dispatch records

The [`send` tool](host.md#send-work-to-a-project) writes these `EntryRecord.kind` and `data` pairs in the destination project. The `data.conversation` field identifies the destination conversation. On the timeline, the entry's own `conversationId` identifies the log instead.

```ts
type ChatAddress = { project: string; conversation: number };
type DispatchEventData = { text: string; at: number; conversation: number };

type DispatchEntry =
	| {
		kind: "tau.dispatch.created";
		data: DispatchEventData & {
			source: ChatAddress;
			destination: ChatAddress;
			from?: { project: string; workflow: string; key: string };
		};
	}
	| {
		kind: "tau.dispatch.admitted";
		data: DispatchEventData & { submission: number };
	}
	| { kind: "tau.dispatch.failed"; data: DispatchEventData };
```

- `tau.dispatch.created` appears in the destination transcript and timeline. Its origin is separate from the prompt. `source.project` may be `"@tau"`, and `from` appears only for a workflow reference. A link grants no access. Use the paired [server chat route](#server-chat) for an `@tau` source.
- `tau.dispatch.admitted` appears once on the timeline when the destination admits the brief. It identifies the submission, not the outcome of the run. The brief appears as ordinary input in the conversation.
- `tau.dispatch.failed` is a timeline event with safe text when the delivery task records a fault. The project's [`faults` page](host.md#decisions-events-and-faults) includes terminal `tau.deliver` faults even if the workflow is no longer available. Check it as well as the timeline. A creation event alone does not confirm admission or failure.

### Telemetry

`metrics` returns `StoredMetric` rows. Each row describes one 10-second interval and one set of attribute values. A nonfinite measurement makes its row's `sum`, `min`, and `max` null. `traces` and `trace` return `StoredTrace` records. Span times are epoch milliseconds at microsecond resolution. An event's `timeMs` is relative to its span's start.

```ts
type AttributeValue = string | number | boolean | string[] | number[] | boolean[];
type SpanAttributes = Record<string, AttributeValue>;
type StoredMetric = {
	intervalMs: number;
	name: string;
	kind: "counter" | "upDownCounter" | "histogram";
	unit?: string;
	attributes: SpanAttributes;
	count: number;
	sum: number | null;
	min: number | null;
	max: number | null;
};
type StoredSpan = {
	id: string;
	traceId: string;
	parentId?: string;
	name: string;
	startedMs: number;
	endedMs: number;
	attributes: SpanAttributes;
	events: { name: string; timeMs: number; attributes: SpanAttributes }[];
	links: { traceId: string; spanId: string; attributes?: SpanAttributes }[];
	status:
		| { status: "ok" }
		| { status: "error"; error?: { name: string; message: string } };
};
type StoredTrace = {
	traceId: string;
	spans: StoredSpan[];
};
```

### Messages

`model` holds model-facing messages. Images contain base64 data. `timestamp` is in milliseconds.

```ts
type TextContent = { type: "text"; text: string; textSignature?: string };
type ImageContent = { type: "image"; data: string; mimeType: string };
type ThinkingContent = {
	type: "thinking";
	thinking: string;
	thinkingSignature?: string;
	redacted?: boolean
};
type ToolCall = {
	type: "toolCall";
	id: string;
	name: string;
	arguments: JsonObject;
	thoughtSignature?: string;
	namespace?: string;
	argumentsError?: string
};
type Usage = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	reasoning?: number;
	imageOutput?: number;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
		totalFromProvider?: boolean
	};
};
type Tool = {
	name: string;
	description: string;
	parameters: JsonObject;
	constrainedSampling?:
		false
		| { type: "json_schema"; strict: "prefer" | "require" }
		| { type: "grammar"; variants: { openai_lark?: string; openai_regex?: string } }
};
type AssistantDiagnostic = {
	type: string;
	timestamp: number;
	error?: {
		name?: string;
		message: string;
		stack?: string;
		code?: string | number
	};
	details?: JsonObject
};
type DeferredHandle = {
	provider: string;
	modelId: string;
	api: string;
	id: string;
	expiresAt?: number;
	pollAfterMs?: number;
	data?: JsonValue
};
type NestedToolCalls = {
	calls: {
		id: string;
		name: string;
		arguments?: JsonObject;
		argumentsBytes?: number;
		status: "ok" | "error" | "unfinished";
		durationMs?: number;
		error?: string
	}[];
	complete: boolean
};
type Message =
	| {
		role: "system";
		content: string | TextContent[];
		sections?: Record<string, string | null>;
		toolsAdded?: Tool[];
		toolsRemoved?: { name: string }[];
		timestamp: number
	}
	| { role: "user"; content: string | (TextContent | ImageContent)[]; timestamp: number }
	| {
		role: "assistant";
		content: (TextContent | ThinkingContent | ToolCall)[];
		api: string;
		provider: string;
		model: string;
		responseModel?: string;
		responseId?: string;
		providerThinkingLevel?: string;
		thinkingLevel?: string;
		diagnostics?: AssistantDiagnostic[];
		usage: Usage;
		stopReason:
			"pending"
			| "stop"
			| "length"
			| "toolUse"
			| "error"
			| "aborted"
			| "deferred";
		deferred?: DeferredHandle;
		errorMessage?: string;
		rawStopReason?: string;
		endTurn?: boolean;
		timestamp: number;
		durationMs?: number
	}
	| {
		role: "toolResult";
		toolCallId: string;
		toolName: string;
		content: (TextContent | ImageContent)[];
		details?: JsonValue;
		usage?: Usage;
		nestedCalls?: NestedToolCalls;
		isError: boolean;
		timestamp: number;
		durationMs?: number
	};
```

### Conversation documents

Only present documents appear in `docs`. `pi.agent` holds stored settings. `pi.inbox` holds queued submissions. `pi.live` holds the current run and presentation and can include a persisted `contextUsage` sample. Its `model` is a `provider/modelId` string, and `estimated` distinguishes an estimate from a provider count. See [conversation summaries](host.md#conversation-summaries) for when Tau reports the sample. `pi.usage` holds separate usage totals keyed by `provider/modelId` or tool name. `pi.provider` holds a provider-facing session identity as `{ sessionId: string }`.

A parked tool slot has status `sleeping` or `waiting` and no `output`. Tool result `durationMs` measures elapsed time from the tool task's first run, including parked time and downtime across restarts. Older records retain their original durations.

```ts
type AgentState = {
	model?: { provider: string; modelId: string };
	thinkingLevel?:
		"off"
		| "minimal"
		| "low"
		| "medium"
		| "high"
		| "xhigh"
		| "max";
	extensions?:
		string[]
		| { add?: string[]; remove?: string[] };
	tools?:
		string[]
		| { remove: string[] };
	modelTools?:
		string[]
		| { remove?: string[]; add?: string[] };
	instructions?: string;
	cwd?: string;
	maxTurns?: number;
	compaction?: {
		enabled?: boolean;
		reserveTokens?: number;
		keepRecentTokens?: number;
		backgroundTokens?: number;
		modelOverrides?: Record<string, {
			enabled?: boolean;
			reserveTokens?: number;
			keepRecentTokens?: number;
			backgroundTokens?: number
		}>
	};
};
type InboxState = {
	items: (
		| {
			id: number;
			mode: "steer" | "followUp";
			content: string | (TextContent | ImageContent)[];
			entry?: { kind: string; data?: JsonValue };
			onAbort?: "keep"
		}
		| { id: number; mode: "write"; entry: JsonObject }
	)[]
};
type UsageState = { models: Record<string, Usage>; tools: Record<string, Usage> };
type ToolDiagnostic = { severity: "info" | "warn" | "error"; message: string; code?: string };
type ToolSlot = {
	callId: string;
	name: string;
	status: "pending" | "running" | "sleeping" | "waiting" | "done";
	output?: string;
	droppedBytes?: number;
	droppedLines?: number;
	details?: JsonValue;
	diagnostics?: ToolDiagnostic[];
	taskId?: number;
	unoffered?: true;
	entry?: number
};
type NestedToolSlot = Omit<ToolSlot, "taskId" | "unoffered" | "entry"> & {
	parentCallId: string;
	parentTaskId: number;
	taskId: number;
	arguments: JsonObject;
	summary?: {
		isError: boolean;
		durationMs?: number;
		usage?: Usage;
		error?: string
	}
};
type LiveState = {
	contextUsage?: { model: string; tokens: number; estimated: boolean };
	run?: {
		taskId: number;
		inputs: number[];
		turns: number;
		first?: number;
		afterRun?: { tasks?: number[] };
		yield?: { answer: number; tasks: number[] }
	};
	generation?: {
		attempt: number;
		message?: Extract<Message, { role: "assistant" }>;
		retry?: { at: number; error: string };
		deferred?: { pollAt: number }
	};
	tools?: ToolSlot[];
	nestedTools?: NestedToolSlot[];
	compactions?: {
		taskId: number;
		trigger: "manual" | "threshold" | "overflow";
		blocking: boolean;
		attempt: number;
		retry?: { at: number; error: string }
	}[];
	compactionFailure?: { taskId: number; trigger: "manual" | "threshold" | "overflow"; error: string };
	runFailure?: {
		taskId: number;
		inputs: number[];
		reason:
			"model_error"
			| "no_model"
			| "aborted"
			| "reset"
			| "faulted"
			| "orphaned"
			| "interrupted"
			| "restart_limit"
			| "nothing_to_answer"
			| "turn_limit";
		detail?: string;
		first?: number
	};
};
```
