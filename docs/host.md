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

Each pattern matches the entire `provider/modelId` string. A `*` matches any number of characters, including `/`. Every other character is literal. You can still select hidden models with `create` and `setModel`. Restart Tau to apply changes.

### Override a model's context window

Compaction thresholds follow each model's context window. To replace a catalog value, add `contextWindows` to `~/.tau/config.json`:

```json
{"contextWindows": {"openai/gpt-6.2-sol": 500000}}
```

Each key is an exact `provider/modelId` and each value is a positive integer of tokens. The value applies to the bundled catalog and to `pi.dev` updates. It does not apply to Radius or to extension providers. Restart Tau to apply changes.

### Launch the server from code

`startServer` from `tau/server` takes a `MutableModels` registry in `ServerOptions.models`. The host uses one mutable registry to install extension providers. `ServerOptions.models` no longer accepts a function that returns `Models`.

## Data and backup

An ordinary file-copy backup requires Tau to be stopped. SQLite uses WAL, so a copy of only the live database file is unsafe. A backup needs `~/.tau/projects/`, `~/.tau/devices.json`, `~/.tau/config.json` if present, extension code and dependencies or recoverable snapshot targets, provider credentials, and working repositories and worktrees. Extension links alone do not preserve their targets. Stores, telemetry, and credentials can contain sensitive data, so protect the backup.

While Tau is stopped, you can delete or omit a project's `telemetry.sqlite` without losing work. Keep each project's `attachments/` directory with its store.

## Restart

All projects run in one server process, so an interruption affects them together. Startup resumes durable work and overdue timers. An interrupted safe tool can replay, while an unsafe tool returns an interruption error instead of running again automatically. Five consecutive interruptions without durable progress fault ordinary tasks.

## Projects

A project has a name, an absolute working directory on the server, and an ordered list of extension names. The name matches `^[a-z0-9][a-z0-9-]{0,62}$`. Each project has its own store, harness, and registry. Its SQLite store is `~/.tau/projects/<project>/store.sqlite`, with a lock beside it.

`bind` stores and opens the project. Repeating the same binding returns `repeated: true`. A different working directory or extension list returns `conflict` with the stored project, and list order matters. `addExtensions` appends names that are not already in the list. Both calls accept names without code on the server. A project's `missing` list names extensions absent from the server's loaded extensions. `removeExtensions` drops listed names and ignores names not in the project. Conversations stop using a removed extension's tools and sections. A task phase that is already running finishes with its old code. The extension's other unfinished tasks wait until you add it back.

The stock launcher restores the built-in model catalogs without network access before it starts the server. The server starts in this order:

1. It loads extensions and prepares the Tau home.
2. It loads devices and installs extension chat providers. It then scans project directories. For each project, it takes the lock, opens telemetry, and opens the store with an empty registry.
3. It reads the project record and skips directories with invalid names, missing records, or records for another project.
4. It finds the event log, installs the built-in `system-prompt`, `coding-tools`, `codemode`, and `agents-md` extensions and the available project extensions, builds the default selection, and resumes the project's harness.
5. It reports task warnings, opens the admin socket, and listens for HTTP requests.

A repeated `bind` can finish opening a store that has no project record. A project extension absent at startup is not installed, so its tasks cannot run until its code is available.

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

Each row gives the fields in the JSON body and inside `result`. A question mark marks an optional field. Conversation, entry, and decision IDs are scoped to a project. Pages have the shape `{ items, next? }` and a default limit of 50. All calls can return transport or validation refusals described in the [protocol reference](protocol.md). The last column lists additional call-specific refusals.

| Call | Body | Result | Additional refusals |
| --- | --- | --- | --- |
| `extensions` | `{}` | `items: { name, workflow, schema? }[]` | none |
| `models` | `{ refresh?: boolean }` | `items: { model, name, imageInput?: true }[]` | `model_refresh_failed` |
| `projects` | `{}` | `items: ProjectView[]` | none |
| `bind` | `project, workdir, extensions` | `project, repeated` | `conflict`, `busy` |
| `addExtensions` | `project, extensions` | `project` | `unknown_project`, `busy` |
| `removeExtensions` | `project, extensions` | `project` | `unknown_project`, `busy` |
| `options` | `project` | `items: { extension, schema, value, errors }[]` | `unknown_project`, `busy` |
| `setOptions` | `project, extension, patch` | `value` | `unknown_project`, `extension_not_loaded`, `bad_options`, `busy` |
| `create` | `project` and either `workflow` or `model` | `conversation` | `unknown_project`, `extension_not_loaded`, `not_a_workflow`, `unknown_model`, `options_invalid`, `busy` |
| `conversations` | `project, cursor?, limit?` | page of `{ conversation, owner?, state, name?, model?, thinkingLevel?, runFailureReason?, contextUsage? }` | `unknown_project`, `bad_cursor` |
| `rename` | `project, conversation, name` | `{}` | `unknown_project`, `unknown_conversation`, `event_log`, `bad_request` |
| `open` | `project, conversation`, and at most one of `after` or `initialEntryLimit` | stream | `unknown_project`, `unknown_conversation` |
| `history` | `project, conversation, cursor?, limit?, minEntryId?, maxEntryId?, order?` | page of entries | `unknown_project`, `unknown_conversation`, `bad_cursor` |
| `putAttachment` | `project, mimeType, data` | `id` | `unknown_project`, `too_large` |
| `getAttachment` | `project, id` | `mimeType, data` | `unknown_project` |
| `input` | `project, conversation, text, requestId, attachments?, image?, whenBusy?, whenIdle?` | `submission` | `unknown_project`, `unknown_conversation`, `event_log`, `image_unsupported`, `idle` |
| `continue` | `project, conversation, requestId` | `submission` | `unknown_project`, `unknown_conversation`, `event_log`, `busy` |
| `stop` | `project, conversation` | `{}` | `unknown_project`, `unknown_conversation`, `event_log` |
| `setModel` | `project, conversation, model, thinkingLevel?` | `{}` | `unknown_project`, `unknown_conversation`, `event_log`, `unknown_model` |
| `inbox` | `{}` | stream | `busy` |
| `decision` | `project, decision` | `decision, text, then?` | `unknown_project`, `unknown_decision` |
| `answer` | `project, decision, basis, choice, annotations` | `decision, repeated` | `unknown_project`, `unknown_decision`, `not_open`, `stale_basis`, `unknown_choice`, `bad_annotation`, `conflict`, `extension_not_loaded` |
| `timeline` | `project, after?` | stream | `unknown_project` |
| `faults` | `project, cursor?, limit?` | page of faults | `unknown_project`, `bad_cursor` |
| `metrics` | `project, name, startMin?, startMax?, attributes?` | `items: StoredMetric[]` | `unknown_project`, `telemetry_unavailable` |
| `traces` | `project, name?, startMin?, startMax?, errors?, attributes?, cursor?, limit?` | page of `StoredTrace` | `unknown_project`, `telemetry_unavailable`, `bad_cursor` |
| `trace` | `project, traceId` | `trace: StoredTrace` | `unknown_project`, `telemetry_unavailable`, `unknown_trace` |
| `telemetry` | `{}` | `items: { source: string, schema: TelemetrySchemaDefinition }[]` | none |

`ProjectView` contains `project`, `workdir`, `extensions`, and `missing`. Conversation and entry IDs are positive integers. `after` is a nonnegative entry ID, and `limit` is a positive integer. History `order` is `ascending` or `descending`. Each answer annotation has `text` and an optional `range` with numeric `start` and `end`. A decision that advertises `annotationImages: true` also accepts PNG [attachment references](protocol.md#project-attachments) in a note's `attachments` array.

The `extensions` field is an array of strings, `patch` is a JSON object, `basis` is a positive entry ID, and `refresh` is a boolean. Telemetry filters are described below. The [protocol reference](protocol.md#png-input) defines the `image` object. The [project attachments reference](protocol.md#project-attachments) defines ordered file references and upload types. `workflow` and `model` are mutually exclusive. The [wire shapes](protocol.md#versions-and-owned-shapes) describe records and result fields.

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

`open` watches any conversation, including one created by a workflow. Its optional `initialEntryLimit` is an integer from 0 to 100 and affects only the first frame. It cannot be combined with `after`. See [conversation windows](protocol.md#conversation-windows) for defaults, paging, and reconnects.

`input` submits text and can include named [project attachments](protocol.md#project-attachments) or an inline PNG. Its `whenBusy` field accepts `steer` or `followUp` and defaults to `followUp`. A steer joins at a tool boundary, while a follow-up waits for another run. A steer to an idle conversation starts a run unless `whenIdle: "reject"` is set. `continue` submits a continuation and refuses a busy conversation.

For a new image submission, Tau checks the conversation's configured model against the current registry at admission. This check does not pin the model for later requests. Repeating an accepted image submission with the same body returns the first submission even if the model has changed.

`putAttachment` stores immutable files in `~/.tau/projects/<project>/attachments/` under their content IDs. For an inline PNG, Tau writes `<sha256>.png` there before committing the submission. Equal PNG bytes in a project share one file. Tau never writes the attachment into the working directory. The store also keeps the original base64 as model content so `open` and `history` can replay it without a file request.

A file write failure prevents the submission from committing. An interruption or store failure after file publication can leave an unreferenced file. Stopping a queued image input before it reaches history can also leave its file. Tau does not collect these files. A process crash during the file write can leave a hidden temporary file.

`stop` withdraws queued inputs and aborts ordinary work. Open decisions and background tasks remain. A repeated stop can abort a newer run. `setModel` changes the model and optional `thinkingLevel`, one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. The change affects the next model request, including one in a running conversation.

## Decisions, events, and faults

`inbox` watches open decisions across projects. `decision` returns the record, the text of its basis entry, and the continuation task's state as `then` when available. `answer` records the answering device. The [decision and event reference](primitives.md) defines the answer rules.

`timeline` watches the project's event log. Its conversation ID can be used with `history`. The host refuses `input`, `continue`, `stop`, and `setModel` on that log.

`faults` scans terminal tasks of available project extension task kinds and returns faulted tasks, newest task ID first. Each item has the shape from `core/src/host/faults.ts`.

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

The decision appears only when its current continuation is that task. The result omits faults of missing extension kinds. The scan can read more tasks than the requested page size.

## Telemetry

Tau stores telemetry in `~/.tau/projects/<project>/telemetry.sqlite` and keeps 90 days of data. pi-ai records model cost, tokens, and request duration. pi-durable records task phase durations and outcomes. `tau.decision.wait` measures the time in milliseconds between a decision's request and its first accepted answer. Its attributes are the continuation `task` and the accepted `choice`.

Recording does not wait for SQLite. If the telemetry database fails to open, Tau logs the error as `tau: telemetry <project>: <message>` and opens the project without telemetry. Settled spans usually appear within a second. Metrics appear after their 10-second interval ends. A clean shutdown also writes partial intervals.

`metrics` returns measurements aggregated by interval and attribute values. Its inclusive `startMin` and `startMax` bounds apply to interval start times in Unix epoch milliseconds. Attribute filters take strings, numbers, or booleans and must all match the same row.

`traces` returns whole traces, newest first, with a default limit of 50. Its `name` and inclusive time bounds match the earliest stored span in each trace. All supplied attributes must match a single span, which can be anywhere in the trace. Pass `errors: true` to require at least one error span. Omitting `errors` or setting it to `false` leaves error status unfiltered. With a cursor, any filters you supply must match the saved filters. `trace` fetches one trace by ID in the given project.

`telemetry` lists the pi-durable, pi-ai, and Tau schemas, then schemas from loaded extensions in catalogue order. See [Record metrics](extensions.md#record-metrics) to add an extension schema.

## Structural calls and reload

`bind`, `addExtensions`, `removeExtensions`, `options`, `setOptions`, `create`, and reload share a queue. They run one at a time. When the server is stopping, queued or new structural calls return `busy`.

See [extension loading and reload](extensions.md#load-and-reload) for validation and publication failures.
