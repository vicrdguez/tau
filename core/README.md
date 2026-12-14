# tau

These names are re-exports. They do not shield an extension from changes in pi-ai or pi-durable.

`./helpers.js` denotes the local helper module, not a public package path. Other relative origins name internal modules. Package origins name their source package and subpath. Only tests import `tau/testing`. Only server launchers import `tau/server`.

## `tau`

| Name | Kind | Origin |
| --- | --- | --- |
| `Annotation` | type | `../store/types.js` |
| `AttachmentRef` | type | `../store/types.js` |
| `Decision` | type | `../store/types.js` |
| `DecisionId` | type | `../store/types.js` |
| `DecisionInput` | type | `../store/decisions.js` |
| `DecisionPublication` | type | `../store/types.js` |
| `DeviceId` | type | `../store/types.js` |
| `ExtensionModule` | type | `../host/index.js` |
| `EventData` | type | `../store/types.js` |
| `ModelCatalog` | type | `../host/index.js` |
| `Provider` | type | `../host/index.js` |
| `RequestDraft` | type | `../store/decisions.js` |
| `RoleSettings` | type | `./helpers.js` |
| `StartFromReference` | type | `../host/index.js` |
| `WorkflowInputData` | type | `../host/index.js` |
| `WorkflowReader` | type | `../host/index.js` |
| `WorkflowReference` | type | `../host/index.js` |
| `WorkflowView` | type | `../host/index.js` |
| `conversationName` | value | `../store/names.js` |
| `decision` | value | `../store/decisions.js` |
| `emit` | value | `../store/events.js` |
| `eventLog` | value | `../store/events.js` |
| `modelChoice` | value | `./helpers.js` |
| `options` | value | `./helpers.js` |
| `proposeConversationName` | value | `./helpers.js` |
| `prose` | value | `./helpers.js` |
| `qualifyWorkflowReference` | value | `../host/index.js` |
| `readProjectSnapshot` | value | `../store/project-snapshots.js` |
| `request` | value | `../store/decisions.js` |
| `role` | value | `./helpers.js` |
| `saveProjectSnapshot` | value | `../store/project-snapshots.js` |
| `saveWorkspaceSnapshot` | value | `../store/project-snapshots.js` |
| `setConversationName` | value | `../store/names.js` |
| `withAnnotationImages` | value | `../store/project-snapshots.js` |
| `withdraw` | value | `../store/decisions.js` |

`options(name, schema, check?)` accepts an optional whole-value check returning field errors (`{ path, message }`). See [the extension guide](../docs/extensions.md#imports-and-helpers).

### Workflow records and starts

A workflow (an extension module with `entry`) may export `workflowView: WorkflowView`. Tau advertises a view only where the workflow is loaded and selected. `description` is a nonblank summary (up to 512 characters). `page(reader, { limit, cursor? }, context)` returns `{ items, next? }`; return no more than the requested limit (at most 50), using your own opaque continuation (1–1,024 characters). Return a new continuation or omit it at the end. Each item has an opaque `key` (1–512 characters), `summary` (up to 2,000 characters), and optional `startKey`. `detail(reader, key, context)` returns `{ text, startKey? }` or `undefined` for no match. It can accept an alias such as a user-facing item number. Return the full text: the host serves it in chunks of up to 4,096 UTF-16 code units, and callers use `next` as `offset` on the same record. If the record changes between reads, restart at offset 0. The host refuses a reply over 48 KiB rather than truncating it. Request a smaller page if needed.

`WorkflowReader` has only `snapshot` and exact `entry` reads, scoped to the selected project. Use `reader.entry(id, context)` or `reader.entry(EntryKind, id, context)`; the typed form returns `undefined` for a missing entry or a different kind. Neither requires a conversation ID. These are detached committed reads, not a transaction or a consistent multi-read snapshot. Use snapshots and entries to render only text intended for an agent and its model provider. Do not return private documents, credentials, raw entries, or errors. The host does not expose thrown error details or malformed results. View callbacks must not mutate state or perform external effects.

For example, `workflow_records({ query: { kind: "detail", project: "news", workflow: "bulletin", key: "7" } })` can return `ref: { project: "news", workflow: "bulletin", key: "7:422" }`. Use `kind: "views"` with a project to discover views, `kind: "list"` with a project and workflow to page through records, and `kind: "detail"` with a key to read one. A page with `next` is not exhausted, even if it has no matches.

A `WorkflowReference` is `{ project, workflow, key }`. Only a workflow knows what its opaque start key means. If a workflow also exports `startFromReference`, the host qualifies each returned `startKey` using the actual project and workflow, never a lookup alias. The reference identifies an exact filing, not a number whose meaning can change. It grants no access and does not reserve a filing. Inside a local tool, `await qualifyWorkflowReference(api, "bulletin", key, context)` uses the caller's stored project binding. The helper rejects a missing or invalid binding, workflow name, or key. It does not look up the workflow or test the record's eligibility.

`startFromReference: StartFromReference` receives `(tx, { reference, prompt? }, context)` in the destination creation commit, after the host checks options and before creation writes. Recheck the exact filing and its current eligibility. Refuse a stale reference or a filing that another start has already claimed. Do table reads here, not in the later claim. Do not write during validation. Return `{ kind: "refused", message }` with text safe for the operator and sender's model, or `{ kind: "ready", prompt, claim? }` with nonblank first user text and any supplied context. The [send text limit](../docs/host.md#send-work-to-a-project) also applies to this generated prompt.

Tau runs the workflow's normal `entry` for creation, then calls `claim(tx, { conversation, cwd, at })` if supplied. Use the claim to update the filing and record its destination in the same commit as creation, dispatch records, receipt, and delivery task. A refusal or exception rolls back that commit, including lazy option or record document writes. Do not perform external effects or admit input in the claim. The first input is admitted in a separate commit. Follow the [commit order](../docs/primitives.md#commit-order). Reading a view never calls `startFromReference`.

Use `WorkflowInputData` for a workflow-delivered input's `entry.data`. Set `tauReplyTo?: DecisionId` only when delivering new written owner notes from an answered decision to that decision's own conversation. Leave it unset for filings, sent prompts, unattended messages, and quoted or historical notes. It does not answer the decision or grant authority on its own. The host requires the linked answer to have nonblank notes and this input to be the last placed submission of an otherwise eligible [live send call](../docs/host.md#who-can-send).

## `tau/ai`

| Name | Kind | Origin |
| --- | --- | --- |
| `AssistantMessage` | type | `@earendil-works/pi-ai` |
| `AssistantMessageEvent` | type | `@earendil-works/pi-ai` |
| `ImageContent` | type | `@earendil-works/pi-ai` |
| `Message` | type | `@earendil-works/pi-ai` |
| `Model` | type | `@earendil-works/pi-ai` |
| `SimpleStreamOptions` | type | `@earendil-works/pi-ai` |
| `TextContent` | type | `@earendil-works/pi-ai` |
| `Tool` | type | `@earendil-works/pi-ai` |
| `ToolCall` | type | `@earendil-works/pi-ai` |
| `ToolResultMessage` | type | `@earendil-works/pi-ai` |
| `TranscriptContext` | type | `@earendil-works/pi-ai` |
| `Usage` | type | `@earendil-works/pi-ai` |
| `createAssistantMessageEventStream` | value | `@earendil-works/pi-ai` |
| `getCurrentSystemPrompt` | value | `@earendil-works/pi-ai` |
| `getCurrentTools` | value | `@earendil-works/pi-ai` |

## `tau/durable`

| Name | Kind | Origin |
| --- | --- | --- |
| `Agent` | type | `@earendil-works/pi-durable` |
| `AgentChange` | type | `@earendil-works/pi-durable` |
| `AgentDoc` | value | `@earendil-works/pi-durable` |
| `Codemode` | value | `../host/catalogue.js` |
| `CodingTools` | value | `@earendil-works/pi-durable/tools` |
| `Conversation` | type | `@earendil-works/pi-durable` |
| `ConversationId` | type | `@earendil-works/pi-durable` |
| `Cursor` | type | `@earendil-works/pi-durable` |
| `EntryId` | type | `@earendil-works/pi-durable` |
| `EntryRecord` | type | `@earendil-works/pi-durable` |
| `Extension` | type | `@earendil-works/pi-durable` |
| `GenerationTask` | value | `@earendil-works/pi-durable` |
| `Harness` | value | `@earendil-works/pi-durable` |
| `HarnessInspection` | type | `@earendil-works/pi-durable` |
| `HarnessOptions` | type | `@earendil-works/pi-durable` |
| `JsonObject` | type | `@earendil-works/pi-durable` |
| `LiveDoc` | value | `@earendil-works/pi-durable` |
| `MemoryStorage` | value | `@earendil-works/pi-durable` |
| `ModelRef` | type | `@earendil-works/pi-durable` |
| `NodeExecutionEnv` | value | `@earendil-works/pi-durable/env/node` |
| `PhaseHandler` | type | `@earendil-works/pi-durable` |
| `Registry` | type | `@earendil-works/pi-durable` |
| `RunningTask` | type | `@earendil-works/pi-durable` |
| `Storage` | type | `@earendil-works/pi-durable` |
| `Submission` | type | `@earendil-works/pi-durable` |
| `SubmissionDraft` | type | `@earendil-works/pi-durable` |
| `TaskId` | type | `@earendil-works/pi-durable` |
| `TaskRecord` | type | `@earendil-works/pi-durable` |
| `TaskRuntime` | type | `@earendil-works/pi-durable` |
| `ToolExecutionApi` | type | `@earendil-works/pi-durable` |
| `ToolExecutionResult` | type | `@earendil-works/pi-durable` |
| `ToolRegistration` | type | `@earendil-works/pi-durable` |
| `Tx` | type | `@earendil-works/pi-durable` |
| `UsageDoc` | value | `@earendil-works/pi-durable` |
| `UsageState` | type | `@earendil-works/pi-durable` |
| `configure` | value | `@earendil-works/pi-durable` |
| `createRegistry` | value | `@earendil-works/pi-durable` |
| `defineDoc` | value | `@earendil-works/pi-durable` |
| `defineEntry` | value | `@earendil-works/pi-durable` |
| `defineExtension` | value | `@earendil-works/pi-durable` |
| `defineSignal` | value | `@earendil-works/pi-durable` |
| `defineTask` | value | `@earendil-works/pi-durable` |
| `defineTool` | value | `./define-tool.js` |
| `hook` | value | `@earendil-works/pi-durable` |
| `hookTask` | value | `@earendil-works/pi-durable` |
| `openNodeSqliteStorage` | value | `@earendil-works/pi-durable/storage/sqlite/node` |

## `tau/schema`

| Name | Kind | Origin |
| --- | --- | --- |
| `JsonSchema` | type | `@earendil-works/pi-schema` |
| `arr` | value | `@earendil-works/pi-schema` |
| `compile` | value | `@earendil-works/pi-schema` |
| `int` | value | `@earendil-works/pi-schema` |
| `lit` | value | `@earendil-works/pi-schema` |
| `num` | value | `@earendil-works/pi-schema` |
| `obj` | value | `@earendil-works/pi-schema` |
| `oneOf` | value | `@earendil-works/pi-schema` |
| `opt` | value | `@earendil-works/pi-schema` |
| `str` | value | `@earendil-works/pi-schema` |

## `tau/chord`

| Name | Kind | Origin |
| --- | --- | --- |
| `BACKGROUND_CONTEXT` | value | `@earendil-works/chord/context` |
| `Context` | type | `@earendil-works/chord/context` |
| `Draft` | type | `@earendil-works/chord/delta` |

## `tau/telemetry`

| Name | Kind | Origin |
| --- | --- | --- |
| `NOOP_TELEMETRY_METRICS` | value | `@earendil-works/pi-telemetry` |
| `TelemetrySchemaDefinition` | type | `@earendil-works/pi-telemetry` |
| `TypedTelemetryMetrics` | type | `@earendil-works/pi-telemetry` |
| `createTypedMetrics` | value | `@earendil-works/pi-telemetry` |
| `defineTelemetrySchema` | value | `@earendil-works/pi-telemetry` |

## `tau/testing`

| Name | Kind | Origin |
| --- | --- | --- |
| `AnswerInput` | type | `../store/testing.js` |
| `AnswerResult` | type | `../store/testing.js` |
| `FauxResponseStep` | type | `@earendil-works/pi-ai/providers/faux` |
| `Store` | type | `../store/testing.js` |
| `builtInExtensions` | value | `../host/catalogue.js` |
| `createModels` | value | `@earendil-works/pi-ai/models` |
| `fauxAnswer` | value | `../store/testing.js` |
| `fauxAssistantMessage` | value | `@earendil-works/pi-ai/providers/faux` |
| `fauxProvider` | value | `@earendil-works/pi-ai/providers/faux` |
| `fauxText` | value | `@earendil-works/pi-ai/providers/faux` |
| `fauxToolCall` | value | `@earendil-works/pi-ai/providers/faux` |
| `openStore` | value | `../store/testing.js` |
| `renameConversation` | value | `../store/names.js` |

## `tau/server`

| Name | Kind | Origin |
| --- | --- | --- |
| `AdminRequest` | type | `./host/index.js` |
| `AdminResult` | type | `./host/index.js` |
| `DeviceInfo` | type | `./host/index.js` |
| `ExtensionFailure` | type | `./host/index.js` |
| `ExtensionScan` | type | `./host/index.js` |
| `ExtensionSource` | type | `./host/index.js` |
| `ReloadReport` | type | `./host/index.js` |
| `Server` | type | `./host/index.js` |
| `ServerOptions` | type | `./host/index.js` |
| `fromDirectory` | value | `./host/loader.js` |
| `requestAdmin` | value | `./host/admin.js` |
| `startServer` | value | `./host/index.js` |
