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
| `DeviceId` | type | `../store/types.js` |
| `ExtensionModule` | type | `../host/index.js` |
| `EventData` | type | `../store/types.js` |
| `ModelCatalog` | type | `../host/index.js` |
| `Provider` | type | `../host/index.js` |
| `RequestDraft` | type | `../store/decisions.js` |
| `RoleSettings` | type | `./helpers.js` |
| `conversationName` | value | `../store/names.js` |
| `decision` | value | `../store/decisions.js` |
| `emit` | value | `../store/events.js` |
| `eventLog` | value | `../store/events.js` |
| `modelChoice` | value | `./helpers.js` |
| `options` | value | `./helpers.js` |
| `proposeConversationName` | value | `./helpers.js` |
| `prose` | value | `./helpers.js` |
| `readProjectSnapshot` | value | `../store/project-snapshots.js` |
| `request` | value | `../store/decisions.js` |
| `role` | value | `./helpers.js` |
| `saveProjectSnapshot` | value | `../store/project-snapshots.js` |
| `saveWorkspaceSnapshot` | value | `../store/project-snapshots.js` |
| `setConversationName` | value | `../store/names.js` |
| `withAnnotationImages` | value | `../store/project-snapshots.js` |
| `withdraw` | value | `../store/decisions.js` |

`options(name, schema, check?)` accepts an optional whole-value check returning field errors (`{ path, message }`). See [the extension guide](../docs/extensions.md#imports-and-helpers).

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
| `defineTool` | value | `@earendil-works/pi-durable` |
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
