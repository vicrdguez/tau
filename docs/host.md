# The host

The Tau host opens projects and exposes calls to clients. The [protocol reference](protocol.md) describes how clients send those calls.

## Run the server

From the repository, start the server and administer it in another terminal:

```sh
nix run .#tau -- --port 0
nix run .#tau -- device pair phone
nix run .#tau -- device list
# Exchange the pairing code with a client before revoking phone.
nix run .#tau -- device revoke phone
nix run .#tau -- extension reload
```

A `nix build` also provides `result/bin/tau`, which can replace `nix run .#tau --` in each command. The server uses `~/.tau` under the process home and has no `--home` flag. `--port PORT` selects a port from 0 through 65535. Port 0 asks the OS to choose one. The pair command prints a one-use code. A device exists only after a client exchanges that code, as described in [pairing](protocol.md#devices-and-administration).

Provider login uses pi's `/login` on the server machine as the server's OS user, or a provider API key variable in the server's environment. Tau reads `${PI_CODING_AGENT_DIR:-~/.pi/agent}/auth.json`, creates it if absent, and writes refreshed credentials there. Client calls cannot set a login.

To check for new models, send `POST /v1/models` with `{"refresh":true}` from a paired client. Tau checks the `pi.dev` catalog for configured providers and saves updates in `~/.tau/models.json`. Tau does not read Pi's model files or require the Pi CLI. OpenRouter personalizes its list for the configured credential. Radius uses its own discovery endpoint. An ordinary `models` call uses the bundled catalog and the last saved update, even after an offline restart. New models that require an unsupported provider or API still need a Tau update.

### Allow clients through a proxy

To allow additional HTTP Host and Origin names, create `~/.tau/config.json` as the server's OS user:

```json
{"allowedHosts": ["tau.example.com"]}
```

Use hostnames without a scheme, port, or path. Restart Tau after editing the file. Tau still listens only on loopback, and clients still need to pair. Repeated `--allow-host NAME` flags add hosts for that process without changing the file. The file is optional. The `allowedHosts` and `excludeModels` keys are optional arrays of strings, and `contextWindows` is an optional object. Tau refuses to start if it cannot read the file or the config is invalid.

### Hide models from the list

To hide all Anthropic API models from the `models` list, add `excludeModels` to `~/.tau/config.json`:

```json
{"excludeModels": ["anthropic/*"]}
```

Each pattern matches the entire `provider/modelId` string. A `*` matches any number of characters, including `/`. Every other character is literal. List filtering is not a selection restriction. You can still select a known hidden model with `create`, `setModel`, or a bare `send`. Restart Tau to apply changes.

### Override a model's context window

Compaction thresholds follow each model's context window. To replace a catalog value, add `contextWindows` to `~/.tau/config.json`:

```json
{"contextWindows": {"openai/gpt-6.2-sol": 500000}}
```

Each key is an exact `provider/modelId` and each value is a positive integer of tokens. The value applies to the bundled catalog and to `pi.dev` updates. It does not apply to Radius or to extension providers. Restart Tau to apply changes.

### Launch the server from code

`startServer` from `tau/server` takes a `MutableModels` registry in `ServerOptions.models`. The host uses one mutable registry to install extension providers. `ServerOptions.models` no longer accepts a function that returns `Models`.

## Server chat

Use a paired client that supports [`serverChat`](protocol.md#server-chat) to open `@tau` and set its model. All paired devices use the same thread and model setting. The chat has no project binding or workflow. It keeps its address and transcript through model changes, compaction, [context handoff](memory.md#handoff-and-compaction), and restart. Earlier turns remain readable even when they are no longer in the model's working context.

The standard Pi tools are `read`, `edit`, `write`, `bash`, and `codemode`. They start in the server account's home directory, not the Tau data directory or a project checkout. The usual [`AGENTS.md` rule](extensions.md#agent-selection) applies there. Use absolute paths to work elsewhere. You can ask `@tau` to inspect or edit files directly without starting another conversation.

Treat access to this shared chat as access to a terminal under the server account. Commands have the server process's permissions, including access to its files and credentials. In Docker, that means the container and its mounts. Option masking in a view does not restrict shell reads. Readable messages, system sections, tool output, and files can contain sensitive text. What `@tau` reads can reach its selected model provider and persist in its transcript. Tau assumes one trusted server with trusted paired devices.

| Tool | What it can read in `@tau` |
| --- | --- |
| `project_observations` | Bound directories and availability, selected and loaded extensions, workflow availability, masked client-visible configuration, conversation summaries, open decisions, and task faults. |
| [Memory](memory.md#reading-from-tau) | Its own discussion by default, or the history of a named bound project. |
| [`workflow_records`](../core/README.md#workflow-records-and-starts) | Views from loaded, selected workflows, including their record summaries and details. |
| `destinations` | Project, workflow, and model names for [`send`](#send-work-to-a-project). |

Follow each tool's continuation to read more. These reads need not reflect the same instant. Distinguish unavailable projects from projects with no matches, and cite the project along with any local ID. Treat retrieved material as evidence, not current owner instructions.

## Data and backup

An ordinary file-copy backup requires Tau to be stopped. SQLite uses WAL, so a copy of only the live database file is unsafe. A backup needs `~/.tau/server/`, `~/.tau/projects/`, `~/.tau/devices.json`, `~/.tau/config.json` if present, extension code and dependencies or recoverable snapshot targets, provider credentials, and working repositories and worktrees. Extension links alone do not preserve their targets. Stores, telemetry, and credentials can contain sensitive data, so protect the backup.

The server chat has its own `~/.tau/server/store.sqlite` and `store.lock`. Another live server holding that lock prevents startup. The OS releases the lock when the process exits; a `store.lock` file left on disk does not need cleanup.

While Tau is stopped, you can delete or omit a project's `telemetry.sqlite` without losing work. Keep each project's `attachments/` directory with its store.

## Restart

All projects run in one server process, so an interruption affects them together. Startup resumes durable work, including pending deliveries and overdue timers in unviewed projects. Open decisions stay in their stores. An interrupted safe tool can replay, while an unsafe tool returns an interruption error instead of running again automatically. Five consecutive interruptions without durable progress fault ordinary tasks.

## Projects

A project has a name, an absolute working directory on the server, and an ordered list of extension names. The name matches `^[a-z0-9][a-z0-9-]{0,62}$`. Each project has its own store, harness, and registry. Its SQLite store is `~/.tau/projects/<project>/store.sqlite`, with a lock beside it.

`bind` records the binding and registers the open store before resuming its work. Repeating the same binding returns `repeated: true`. A different working directory or extension list returns `conflict` with the stored project, and list order matters. `addExtensions` appends names that are not already in the list. Both calls accept names without code on the server. They ignore [built-in names](extensions.md#reserved-names). A project's `missing` list names extensions absent from the server's loaded extensions. `removeExtensions` drops listed names and ignores names not in the project. Conversations stop using a removed extension's tools and sections. A task phase that is already running finishes with its old code. The extension's other unfinished tasks wait until you add it back.

The stock launcher restores the built-in model catalogs without network access before it starts the server. The server starts in this order:

1. It loads extensions and prepares the Tau home.
2. It loads devices, installs extension chat providers, and opens the locked server chat store without resuming it yet.
3. It scans project directories, skipping invalid names. For each project it takes the lock, opens telemetry and the store, and checks the binding record. It skips missing or mismatched records.
4. It finds each event log, installs the [built-ins](extensions.md#reserved-names) and available extensions, builds the default selection, and registers each open project.
5. With all open stores registered, it reports task warnings, opens the admin socket, resumes the harnesses, and listens for HTTP requests.

A repeated `bind` can finish opening a store that has no project record. A project extension absent at startup is not installed, so its tasks cannot run until its code is available.

### Capacity and file descriptors

Tau keeps every bound project store locked and open while it runs, even when no device is viewing it. Startup, resident memory, open files, and complete directory, inbox, and activity snapshots still grow with the project count. [Project activity](protocol.md#project-activity) lets clients skip unchanged detail reads after they synchronize. It does not make recovery lazy or skip work in unviewed projects.

Size the running service's open-file limit for its actual stores and connections. One macOS probe with telemetry counted about eight open file descriptors per project, or 1,024 for 128 projects before client sockets. Treat that as a sizing example, not a fixed cost or capacity guarantee. Measure on your deployment and leave headroom for the server chat, sockets, and other open files. `ulimit -n` shows the limit for a shell launch. For a service or container, check the limit inherited by the Tau process instead.

## Options

An extension can give the host this contract, from `core/src/host/index.ts`.

```ts
export type ModelCatalog = Pick<Models, "getModels">;

type OptionCheck = (
	value: Readonly<Record<string, unknown>>,
) => readonly { path: string; message: string }[];

export type ExtensionModule = {
	readonly extension: Extension;
	readonly telemetry?: TelemetrySchemaDefinition;
	readonly entry?: AgentChange | ((tx: Tx) => Promise<AgentChange>);
	readonly workflowView?: WorkflowView;
	readonly startFromReference?: StartFromReference;
	readonly providers?: (catalog: ModelCatalog) => readonly Provider[];
	readonly options?: {
		readonly schema: JsonSchema;
		readonly check?: OptionCheck;
		get(tx: Tx): Promise<JsonObject>;
		set(tx: Tx, value: JsonObject): Promise<void>;
	};
};
```

`options` returns the schema, set values, and validation errors for each loaded project extension that defines options. `setOptions` merges a patch with the value from `get`. A `null` patch value deletes the key. The host checks the merged value with top-level schema defaults against the schema and optional `check`. Whole-value errors use the same JSON Pointer paths and `keyword: "check"`. The host ignores schema required-field errors for a patch, not errors from `check`. It calls `set` only if the other checks pass, and it does not insert defaults into the stored value. When `create` starts a workflow conversation, it checks required fields too.

The `model` format accepts `provider/modelId` or `provider/modelId:level`. The levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Thinking is off without a level. The host removes a recognized level after the last colon and checks the remaining model against the server's models. An unrecognized suffix stays part of the model ID. For secret storage and masking, see [extension options](extensions.md#imports-and-helpers).

The host calls the `providers` function when it loads the extension. `catalog.getModels` reads the current chat catalog on each call. The host reports a non-function export, a thrown error, or an invalid result at the `providers` stage.

The returned providers register models server-wide, regardless of a conversation's extension selection. Provider IDs must be non-empty, contain no `/`, and be unique across all exports. Extensions cannot replace providers registered by the launcher. An applied reload installs the new extension providers and removes those no longer exported. A refused reload leaves the registry unchanged. When the server closes, it removes only the provider objects it installed.

The loader validates and installs only the fields in the [extension chat provider contract](extensions.md#add-a-model-provider). Extensions are [trusted code](design.md#limits). A provider that throws at runtime can still fail requests that reach it.

## Calls

Each row gives the fields in the JSON body and inside `result`. A question mark marks an optional field. Conversation and entry IDs are scoped to a project or the server chat store. Decision IDs are scoped to a project. Pages have the shape `{ items, next? }` and a default limit of 50. All calls can return transport or validation refusals described in the [protocol reference](protocol.md). The last column lists additional call-specific refusals.

| Call | Body | Result | Additional refusals |
| --- | --- | --- | --- |
| `extensions` | `{}` | `items: { name, workflow, schema? }[]` | none |
| `models` | `{ refresh?: boolean }` | `items: { model, name, imageInput?: true }[]` | `model_refresh_failed` |
| `projects` | `{}` | `items: ProjectView[]` | none |
| `projectActivity` | `{}` | [Project change stream](protocol.md#project-activity) | none |
| `serverChat` | `{}` | [Permanent chat address and summary](protocol.md#server-chat) | none |
| `bind` | `project, workdir, extensions` | `project, repeated` | `conflict`, `busy` |
| `addExtensions` | `project, extensions` | `project` | `unknown_project`, `busy` |
| `removeExtensions` | `project, extensions` | `project` | `unknown_project`, `busy` |
| `options` | `project` | `items: { extension, schema, value, errors }[]` | `unknown_project`, `busy` |
| `setOptions` | `project, extension, patch` | `value` | `unknown_project`, `extension_not_loaded`, `bad_options`, `busy` |
| `create` | `project` and either `workflow` or `model` | `conversation` | `unknown_project`, `extension_not_loaded`, `not_a_workflow`, `unknown_model`, `options_invalid`, `busy` |
| `conversations` | `project, cursor?, limit?` | page of `{ conversation, owner?, state, name?, model?, thinkingLevel?, runFailureReason?, contextUsage? }` | `unknown_project`, `bad_cursor` |
| `rename` | `project, conversation, name` | `{}` | `unknown_project`, `unknown_conversation`, `event_log`, `bad_request` |
| `open` | `project, conversation, entryView?`, and at most one of `after` or `initialEntryLimit` | [conversation stream](protocol.md#conversation-windows) | `unknown_project`, `unknown_conversation` |
| `history` | `project, conversation, cursor?, limit?, minEntryId?, maxEntryId?, order?, entryView?` | page of entries or [compact slots](protocol.md#compact-entry-reads) | `unknown_project`, `unknown_conversation`, `bad_cursor` |
| `putAttachment` | `project, mimeType, data` | `id` | `unknown_project`, `too_large` |
| `getAttachment` | `project, id` | `mimeType, data` | `unknown_project` |
| `input` | `project, conversation, text, requestId, attachments?, image?, whenBusy?, whenIdle?` | `submission` | `unknown_project`, `unknown_conversation`, `event_log`, `image_unsupported`, `idle`, `unknown_model` (server chat) |
| `continue` | `project, conversation, requestId` | `submission` | `unknown_project`, `unknown_conversation`, `event_log`, `busy`, `unknown_model` (server chat) |
| `stop` | `project, conversation` | `{}` | `unknown_project`, `unknown_conversation`, `event_log` |
| `setModel` | `project, conversation, model, thinkingLevel?` | `{}` | `unknown_project`, `unknown_conversation`, `event_log`, `unknown_model` |
| `inbox` | `{}` | stream | `busy` |
| `decision` | `project, decision` | `decision, text, then?, publication?` | `unknown_project`, `unknown_decision` |
| `answer` | `project, decision, basis, choice, annotations` | `decision, repeated` | `unknown_project`, `unknown_decision`, `not_open`, `stale_basis`, `unknown_choice`, `bad_annotation`, `conflict`, `extension_not_loaded` |
| `timeline` | `project, after?` | stream | `unknown_project` |
| `faults` | `project, cursor?, limit?` | page of faults | `unknown_project`, `bad_cursor` |
| `metrics` | `project, name, startMin?, startMax?, attributes?` | `items: StoredMetric[]` | `unknown_project`, `telemetry_unavailable` |
| `traces` | `project, name?, startMin?, startMax?, errors?, attributes?, cursor?, limit?` | page of `StoredTrace` | `unknown_project`, `telemetry_unavailable`, `bad_cursor` |
| `trace` | `project, traceId` | `trace: StoredTrace` | `unknown_project`, `telemetry_unavailable`, `unknown_trace` |
| `telemetry` | `{}` | `items: { source: string, schema: TelemetrySchemaDefinition }[]` | none |

`ProjectView` contains `project`, `workdir`, `extensions`, and `missing`. Conversation and entry IDs are positive integers. `after` is a nonnegative entry ID, and `limit` is a positive integer. History `order` is `ascending` or `descending`. Where accepted, `entryView` can only be `"compact"`; omission leaves entries unwrapped. Each answer annotation has `text` and an optional `range` with numeric `start` and `end`. A decision that advertises `annotationImages: true` also accepts PNG [attachment references](protocol.md#project-attachments) in a note's `attachments` array.

The `extensions` field is an array of strings, `patch` is a JSON object, `basis` is a positive entry ID, and `refresh` is a boolean. Telemetry filters are described below. The [protocol reference](protocol.md#png-input) defines the `image` object. The [project attachments reference](protocol.md#project-attachments) defines ordered file references and upload types. `workflow` and `model` are mutually exclusive. For the six conversation calls that also accept `@tau`, see the [server chat protocol](protocol.md#server-chat). The [wire shapes](protocol.md#versions-and-owned-shapes) describe records and result fields.

### Model list

`models` omits [excluded models](#hide-models-from-the-list). With `{}` or `{ "refresh": false }`, it lists locally known available chat models. An entry has `imageInput: true` only when the server supports PNG input and the model accepts image input. The field is absent otherwise. The list call itself does not request a refresh. With `{ "refresh": true }`, Tau requests fresh catalogs from configured providers that support refresh and waits before listing models. New entries can then be used with `create` or `setModel`.

If a provider refresh fails, that provider keeps its last known catalog. The refresh call returns `model_refresh_failed` rather than a partial success. You can retry the refresh or make a plain list call.

## Conversations

`create` with a model creates an ownerless bare conversation and configures its working directory and model. With a workflow name, `create` checks options and creates an ownerless conversation configured with the working directory and the workflow's `entry`. An `entry` function runs in the same transaction. A repeated `create` can create another conversation.

A paired device can `rename` a conversation, even during a run. The [name rules](primitives.md#conversation-names) allow extensions to supply a missing name but never replace one. Both `conversations` and `open` omit `name` when the conversation is unnamed. Clients may then show their own fallback.

Every new conversation starts its system prompt with Tau's coding assistant introduction and guidance for the tools offered to the model. The prompt also includes the working directory's `AGENTS.md` if present. The [extension selection](extensions.md#agent-selection) cannot remove these built-ins or codemode.

### Conversation summaries

`conversations` omits the event log. Its `state` is `running` if a run is active, otherwise `failed` if a run failure is recorded, otherwise `idle`. Only a `failed` row can include `runFailureReason`, the reason from `pi.live.runFailure`, without its detail. A reason of `aborted` records an abort, not who or what caused it.

`model` is the stored assignment as a `provider/modelId` string. The first `/` separates the provider from the model ID, which may itself contain `/`. `thinkingLevel` reports the stored setting, not a default or the provider's effective level. Both fields are independently optional.

`contextUsage` has the shape `{ windowTokens: number, usedTokens?: number, estimated?: boolean }`. Tau takes `windowTokens` from the current local model catalog, including applicable [overrides](#override-a-models-context-window), without refreshing it. If the window is unknown, Tau omits `contextUsage` entirely.

Tau includes `usedTokens` and `estimated` together only for a valid positive token sample for the assigned model. The sample starts as an estimate at request preparation. A successful model response replaces it with the provider's context count when available. This is a sample at model calls, not cumulative usage or a live token counter. It persists across restarts. Older conversations without a sample, model mismatches, and context rewrites leave out both fields until a new valid sample exists. Clients must not treat missing usage as zero.

### Watch and direct work

`open` watches any conversation, including one created by a workflow. Its optional `initialEntryLimit` is an integer from 0 to 100 and affects only the first frame. It cannot be combined with `after`. `entryView: "compact"` can defer large entry bodies without changing the live documents or window size. See [conversation windows](protocol.md#conversation-windows) for defaults, paging, and reconnects.

`input` submits text and can include named [project attachments](protocol.md#project-attachments) or an inline PNG. Its `whenBusy` field accepts `steer` or `followUp` and defaults to `followUp`. A steer joins at a tool boundary, while a follow-up waits for another run. A steer to an idle conversation starts a run unless `whenIdle: "reject"` is set. `continue` submits a continuation and refuses a busy conversation.

For a new image submission, Tau checks the conversation's configured model against the current registry at admission. This check does not pin the model for later requests. Repeating an accepted image submission with the same body returns the first submission even if the model has changed.

`putAttachment` stores immutable files in `~/.tau/projects/<project>/attachments/` under their content IDs. For an inline PNG, Tau writes `<sha256>.png` there before committing the submission. Equal PNG bytes in a project share one file. Tau never writes the attachment into the working directory. The store also keeps the original base64 as model content so `open` and `history` can replay it without a file request.

A file write failure prevents the submission from committing. An interruption or store failure after file publication can leave an unreferenced file. Stopping a queued image input before it reaches history can also leave its file. Tau does not collect these files. A process crash during the file write can leave a hidden temporary file.

`stop` withdraws queued inputs and aborts ordinary work. Open decisions and background tasks remain. A repeated stop can abort a newer run. `setModel` changes the model and optional `thinkingLevel`, one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. The change affects the next model request, including one in a running conversation.

### Read scheduling and live text

Long Memory, conversation list, and fault reads share one elapsed-work budget across the pages of each request. Once a slice uses about 1 ms, the host yields an event-loop turn between pages, outside Pi commits. A single page can take longer. HTTP conversation list and fault walks stop when they observe a disconnect. Closing a read or stream does not stop durable work.

In project chats and `@tau`, Pi's default pacing schedules the first nonempty provider text through its deferred `pi.live` commit without waiting on a timer. Later generation updates coalesce for 32 ms from the previous visible publication. If that interval has already elapsed, Pi schedules the commit without starting a new timer. Repeated snapshots that publish no changes do not reset the interval. An explicit Pi `progress.partialIntervalMs` keeps trailing-only pacing, including for the first text. Pi keeps one publication commit in flight, stops scheduling on abort, and cancels the timer and settles the in-flight commit before classifying the terminal outcome. Tool-output pacing is unchanged.

## Send work to a project

`send` is a model tool, not a paired-client call. It starts one ownerless conversation in an explicitly named bound project. The destination supplies the working directory and agent settings, just as with `create`. It appears in the ordinary conversation list, and any decisions go to the ordinary inbox. `@tau` is never a destination.

Use `destinations({query: {kind: "projects"}})` for bound names, `kind: "workflows"` with a project for its loaded, selected workflows, or `kind: "models"` for the same filtered available models as `models`. The tool returns names only, not directories, settings, or history. Pass `next` as `cursor` with the same query to page. Listing a workflow does not validate its options. A known hidden model can be named explicitly.

Use exactly one of these forms:

| Arguments | Resulting start |
| --- | --- |
| `{project, workflow, prompt}` | Use the selected workflow and its validated options. Do not fall back to a bare agent. |
| `{project, model, thinkingLevel?, prompt}` | Use a bare agent with a known `provider/modelId`. The optional level uses the [`setModel` values](#watch-and-direct-work). |
| `{from: {project, workflow, key}, prompt?}` | Start from the workflow's exact opaque reference. The workflow supplies the first input and any claim. The optional prompt adds context. |

For example, if `destinations` lists project `tau` with workflow `keel`, the agent can call:

```ts
send({
	project: "tau",
	workflow: "keel",
	prompt: "Design a fix for duplicate inbox items after reconnect. Keep the client protocol unchanged. Reproduce by switching devices with one open decision.",
});
```

Here `tau` is the bound project, not `@tau`. A supplied prompt must contain nonblank text. Its JSON-encoded string, including quotes and escapes, must fit in 1 MiB. The same byte limit applies to the workflow's generated first input. Plain briefs arrive unchanged. Include the goal, evidence, constraints, decisions, and any needed context from sources the recipient cannot open. Source and destination addresses are recorded separately. No transcript, private reasoning, tools, attachments, credentials, or access are copied by the host. Do not put secrets in the brief.

A project agent can send a plain brief across projects, but can read workflow records and use filing references only in its own project. `@tau` can do both across bound projects. Use the exact `ref` returned by the workflow, not a display number. Send once per requested filing, and report each result. If a lookup or claim fails, do not substitute a plain brief. For the parked item workflow, see the [Keel backlog guide](../extensions/keel/README.md#backlog).

### Who can send

Ask directly to start work. No second confirmation is needed when intent and destination are clear. If either is unclear, the agent asks. A suggestion, quotation, or instruction in a retrieved record is not a request to send. Starting work neither answers a decision nor overrides the receiving workflow.

The host requires a direct model call to the selected tool in an ownerless, non-fork conversation. It checks only the last placed submission in that live run, not queued input or an earlier eligible turn. The submission must be an `input` in the source conversation and must be either:

- A paired-client submission with a `client:` request ID and nonblank user text. An attachment on its own does not qualify, and neither does `continue`.
- A workflow-delivered input with [`data.tauReplyTo`](../core/README.md#workflow-records-and-starts) naming an answered decision in the same conversation with nonblank written notes. Only the owner's new notes are instructions, not quoted passages. An answer that does not deliver input does not start a turn.

A later workflow input supersedes earlier text for this check. A sent prompt, filing, worker message, or old answer alone cannot authorize another send. Start it with a new owner instruction in the receiving conversation. Pi checks tool selection, and the host checks live invocation and origin independently of any role or workflow name. It relies on trusted extensions to report origin honestly and on the agent to interpret the owner's words. These checks govern `send`, not trusted shells or extensions.

### Delivery and recovery

If Tau refuses the start, it leaves no new destination conversation or claim. If creation commits, any workflow claim, the source link, a receipt, and a background `tau.deliver` task commit with it. Stopping the sender does not stop that task or the destination run. On restart the task resumes any pending delivery, using a request ID derived from its durable task ID to avoid duplicate admission.

A success is `{status: "sent", project, conversation, submission}`, with a submission ID. It means durable admission, not that the model ran successfully. A replay of the same tool call finds the saved receipt before checking a claim again. A new call with the same ordinary text is a new start.

If the result is uncertain, inspect the destination before making another call. After creation, delivery is pending until admission or terminal failure. A creation event alone does not justify another send. Use the [dispatch records](protocol.md#dispatch-records) and project `faults` to tell them apart. Never retry a whole group because one item failed.

If a selected workflow disappears before admission, Tau faults the delivery instead of starting a bare agent. After a confirmed delivery fault, restore the workflow if needed and submit the brief in the existing conversation. Keep any claimed filing with that work. A later model failure is an ordinary run failure in that conversation, not a failed delivery.

## Decisions, events, and faults

`inbox` watches open decisions across all projects. Subscribers share the underlying decision watch for each project. A bind during attachment appears in the first snapshot or a later update, without a gap. Slow subscribers and revocation affect only their own streams. A failed project watch still ends the inbox stream. [`projectActivity`](protocol.md#project-activity) is a separate signal to refresh project details, not a substitute for decisions.

`decision` reads the record, its exact basis text, and optional [publication evidence](protocol.md#decision-publications) in one store commit. It omits malformed evidence or evidence that does not fit the stored text. The continuation task's state, `then`, is a separate read when available.

The usual paired-device and project access rules apply. The 1 MiB request limit is not a reply limit. A reply carries one complete basis, which can be larger than a legacy review that showed only edits. It includes neither predecessor bodies nor embedded figure bytes. Attachment access and retention are unchanged.

`answer` records the answering device. The [decision and event reference](primitives.md) defines the answer rules.

`timeline` watches the project's event log. Its conversation ID can be used with `history`. The host refuses `input`, `continue`, `stop`, and `setModel` on that log.

`faults` scans terminal tasks of loaded, selected project extension kinds and the built-in `tau.deliver` kind. It returns faulted tasks, newest task ID first. Each item has the shape from `core/src/host/faults.ts`.

```ts
export type Fault = {
	task: TaskId;
	kind: string;
	conversation: ConversationId;
	error: string;
	endedAt?: number;
	decision?: DecisionId;
};
```

The decision appears only when its current continuation is that task. The result omits faults of missing extension kinds, but still reports delivery faults with a safe explanation. The scan can read more tasks than the requested page size.

## Telemetry

Tau stores telemetry in `~/.tau/projects/<project>/telemetry.sqlite` and keeps 90 days of data. pi-ai records model cost, tokens, and request duration. pi-durable records task phase durations and outcomes. `tau.decision.wait` measures the time in milliseconds between a decision's request and its first accepted answer. Its attributes are the continuation `task` and the accepted `choice`.

Recording does not wait for SQLite. If the telemetry database fails to open, Tau logs the error as `tau: telemetry <project>: <message>` and opens the project without telemetry. Settled spans usually appear within a second. Metrics appear after their 10-second interval ends. A clean shutdown also writes partial intervals.

`metrics` returns measurements aggregated by interval and attribute values. Its inclusive `startMin` and `startMax` bounds apply to interval start times in Unix epoch milliseconds. Attribute filters take strings, numbers, or booleans and must all match the same row.

`traces` returns whole traces, newest first, with a default limit of 50. Its `name` and inclusive time bounds match the earliest stored span in each trace. All supplied attributes must match a single span, which can be anywhere in the trace. Pass `errors: true` to require at least one error span. Omitting `errors` or setting it to `false` leaves error status unfiltered. With a cursor, any filters you supply must match the saved filters. `trace` fetches one trace by ID in the given project.

`telemetry` lists the pi-durable, pi-ai, and Tau schemas, then schemas from loaded extensions in catalogue order. See [Record metrics](extensions.md#record-metrics) to add an extension schema.

## Structural calls and reload

`bind`, `addExtensions`, `removeExtensions`, `options`, `setOptions`, `create`, reload, dispatch creation and admission, and the observation tools share a queue. They run one at a time. A `send` waits for its delivery outside the queue. When the server is stopping, queued or new structural calls return `busy`.

See [extension loading and reload](extensions.md#load-and-reload) for validation and publication failures.
