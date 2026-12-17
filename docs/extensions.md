# Extensions

An extension is a folder whose `index.ts` exports a pi-durable `extension`. Its tools, tasks, hooks, and other pi-durable extension members give agents work to do. A module with an `entry` export is a workflow that a client can use to create a conversation. `entry` supplies the new conversation's settings.

The extension name must match its folder. The [host reference](host.md#options) describes the module type and options, and its [calls table](host.md#calls) lists project calls.

## Imports and helpers

Import Tau's extension author API from `tau`, `tau/ai`, `tau/durable`, `tau/schema`, `tau/chord`, and `tau/telemetry`. Tests can also import `tau/testing`. The [core package export tables](../core/README.md) list each name and its origin. Some names re-export pi packages so extensions share the same imports and dependency versions. Changes in pi-durable behavior still affect those re-exports.

```ts
function options<T extends JsonObject>(
	extension: string,
	schema: Schema<T>,
): {
	readonly schema: Schema<T>;
	get(tx: Tx): Promise<Partial<T>>;
	set(tx: Tx, value: Partial<T>): Promise<void>;
	read(tx: Tx): Promise<T>;
};
function modelChoice(value: string): {
	model: ModelRef;
	thinkingLevel: ModelThinkingLevel | null;
};
function prose<const S extends readonly string[]>(
	directory: string,
	file: string,
	slots: S,
): (facts: { [K in S[number]]: string }) => string;
function conversationName(reader: Pick<Harness, "snapshot">, id: ConversationId, context: Context): Promise<string | undefined>;
function conversationName(tx: Tx, id: ConversationId): Promise<string | undefined>;
function setConversationName(tx: Tx, id: ConversationId, text: string): Promise<void>;
function proposeConversationName(runtime: Pick<TaskRuntime, "entries" | "agent" | "models" | "now" | "signal">, context: Context, options?: { model?: ModelRef }): Promise<string | undefined>;
function role(
	tx: Tx,
	settings: RoleSettings,
	ownership: ConversationOwnership,
): Promise<ConversationId>;
```

`options` defines a project session document named `<extension>.options`. Its `get` returns the set values, `set` replaces them, and `read` merges defaults and validates the result. `read` throws if values are invalid or incomplete. Export the returned object as `options` for clients. Use a closed object schema with flat properties. Mark a model choice with `format: "model"`. Use `provider/modelId` or `provider/modelId:level`. The levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. `modelChoice` returns the model and level for agent settings. Without a level, it returns `thinkingLevel: null`, which turns thinking off.

Call `prose` at module scope to read and check a template before rendering a section. The declared slots must match the `{{name}}` placeholders in the file. The returned function substitutes each placeholder once without escaping or interpreting the inserted text.

`role` creates and configures a conversation in the caller's transaction. Its settings require a model and an extension selection. Supplied settings do not clear inherited settings in task-owned conversations.

For a rule that compares fields, pass `options(name, schema, check)`. The check receives the whole JSON object with schema defaults filled in. It must handle missing or invalid fields and return errors as `{ path, message }` with JSON Pointer paths (for example, `/trunk`). Do not throw for a validation failure or include secret values in errors. Both `read` and the host enforce the check. The host reports its errors on option reads and rejects violating patches before calling `set`.

Mark a secret string with `format: "secret"`. The host returns `true` for a set top-level secret instead of its value. The extension's `set` owns storage. The `options` helper stores secrets in the project store, not a separate vault, so the store and its backups contain secrets in plain text. Read secrets when needed and keep them out of tool results, entries, events, sections, errors, and logs.

## Add a model provider

Export a `providers` function that returns an array of chat providers. Import `ModelCatalog` and `Provider` from `tau` and [pi-ai streaming helpers and types](../core/README.md#tauai) from `tau/ai`.

Each provider supplies `id`, `name`, `auth.apiKey.name`, `auth.apiKey.resolve`, `getModels`, `stream`, and `streamSimple`. The host installs only these fields. Chat messages may include images. Dedicated image generation, classifiers, and provider-owned catalog refresh are not part of this contract.

```ts
import type { ModelCatalog, Provider } from "tau";
import { createProxyProvider } from "./proxy-provider.ts";

export const providers = (catalog: ModelCatalog): readonly Provider[] => [
	createProxyProvider(() => catalog.getModels("anthropic")),
];
```

In this example, `createProxyProvider` is part of your extension. Its `getModels` calls the supplied function and sets each returned model's `provider` field to the proxy's ID. Read the catalog inside `getModels` so the provider sees changes after a refresh.

Keel can show a provider's explanation in a decision when a run fails. On the failed assistant message, add a `user_facing_error` diagnostic with a string in `details.explanation`. Use only text intended for the operator. Keep private reasoning, tokens, and raw provider payloads out of this field. The durable runner uses `errorMessage`, not this diagnostic, to decide whether to retry or compact.

Clients can select a model as `providerId/modelId` without adding the extension to the project. To remove a provider on reload, omit it from the returned array. See the [host reference](host.md#options) for provider ID rules.

## Agent selection

The project default contains all [built-ins](#reserved-names) and available project extensions without `entry`. A workflow is not part of the default. `coding-tools`, [`memory`](memory.md), and `tau-dispatch` are optional for roles. Exact extension and tool selections do not add their tools automatically.

| Agent selection | Extensions received |
| --- | --- |
| No selection | Project default |
| Open role with `{ add, remove }` | Project default adjusted by the role, keeping `system-prompt`, `codemode`, and `agents-md` |
| Closed role with an exact list | The listed extensions plus `system-prompt`, `codemode`, and `agents-md` |

An open role follows changes to the default on its next model request. An in-flight request keeps its selection. A closed role does not acquire extensions added to the project.

To omit `send`, `destinations`, and `workflow_records` from an open role, use `extensions: { remove: [{ name: "tau-dispatch" }] }` in its `AgentChange`. This removes the optional built-in by name, without importing a host object. It does not disable the host's delivery task. Keel uses this removal for open roles other than the designer and exact selection for its closed roles. Tool selection does not grant permission to send. The host independently checks the [live call, ownership, fork, and last input](host.md#who-can-send).

For a closed role, select both its extensions and tools exactly. To filter tools from its own workflow extension, an open role must remove the other roles' tools by name. A prompt section must check its intended audience because a tool filter does not hide sections.

Tau gives every new agent a base system prompt with an introduction, guidance for tools offered to the model, and general response rules. The prompt ends with a `<cwd>` block if the agent has a working directory. The base prompt comes before other sections and role instructions. Tau also includes `AGENTS.md` from the agent's working directory if present. It does not search parent directories.

Tau keeps the `codemode` tool and its nested model tools in every agent's tool selection, including closed roles. Closed roles still choose which coding tools (`read`, `bash`, `edit`, and `write`) to offer.

### Expose workflow records and starts

A module with `entry` can export `workflowView` for read-only records and `startFromReference` to start eligible records. Export these only when the workflow can render safe model-visible text and validate the exact filing in the destination transaction. See the [public workflow types and callback rules](../core/README.md#workflow-records-and-starts) for paging, claiming, and `WorkflowInputData` on delivered owner notes.

### Describe tools in the system prompt

When you call `defineTool` from `tau/durable`, you can set either or both fields:

- `promptSnippet` is a one-line description for the `<tools>` list. Tau adds the tool name.
- `promptGuidelines` is an array of strings. Tau adds each string as a bullet in `<rules>`, even if the tool has no snippet.

Only tools offered to the model contribute snippets or guidelines. Tau follows offered tool order and lists identical guidelines once. Guidelines are flat, with no heading for each tool. Name the tool in each guideline. Write "Use my_tool when ...", not "Use this tool ...".

### Decision models in codemode

The `codemode` tool runs JavaScript in a sandbox. A script can call tools that permit nested calls and return just the results the agent needs. `models.getAvailableOfType("classifier")` lists classifiers with configured credentials. Jev uses the server's TypeSafe or OpenRouter credentials and needs no separate extension.

For example, this script asks Jev for the probability that two findings describe the same defect:

```js
const model = await models.getModelOfType("classifier", "typesafe", "jev-latest");
const result = await models.classify(model, {
	state: { first: "Save drops edits", second: "Changes vanish after saving" },
	questions: {
		duplicate: {
			type: "bool",
			instructions: "Do these findings describe the same defect?",
			criteria: { true: "Same defect", false: "Separate defects" },
		},
	},
});
if (result.stopReason !== "stop") throw new Error(result.errorMessage);
return result.answers.duplicate.probability;
```

## Author rules

### Name conversations without delaying input

Read a name through a harness, hook API, or runtime snapshot. Inside a commit, use the transaction overload instead. It reads a document draft and can initialize an empty slot. Use `setConversationName` to fill that slot. Only the host can replace a name.

For a model proposal after a run, return a hook task that enqueues a conversation-owned background task. Do not await inference in the hook or its foreground task. The background task calls `proposeConversationName` outside its commit and writes a defined result in its own commit. The helper uses the task runtime's `entries`, `agent`, `models`, `signal`, and `now`. It reads the first 20 transcript entries, including inputs with custom entry kinds. It sends only the first user message's leading text (up to 2,000 scalars) to the specified model or the conversation's model. Missing text or unsuccessful inference returns `undefined`; a storage failure propagates.

### Keep module loading free of side effects

Use TypeScript with erasable syntax that needs no build, and end relative imports with `.ts`. The server loads the source files. Keep top-level code free of durable writes and external side effects. The server runs top-level code on load and reload, even when it later refuses the reload.

### Make publishing tools safe to replay

Declare `callers: ["model"]`, `executionMode: "sequential"`, and `replay: "safe"` on a tool that publishes external state. Nested tool calls do not obey the sequential setting. A restart can replay the tool, so read a receipt keyed by `api.taskId`, write it atomically with the publication, and return the saved result on replay.

Validate workflow state inside tools because prompts and role tool lists are not a sandbox. Read external state inside the publishing tool because the model can name stale state. Persist a plan before an external effect, inspect the state, and stop on mismatch. A rerun must neither repeat an effect nor destroy work it cannot prove is its own. Review published immutable state rather than working files so the review covers what will be handed over.

### Publish a decision with history

Append one entry with the full public basis, then call `request(tx, draft)` with optional [`publication`](primitives.md#publication) in the same commit. Record the proposal's UTF-16 boundaries while composing the basis. Keep the document identity stable and track the exact prior decision and basis for that document. Commit that history reference with the decision and the tool receipt, so replay adds no publication.

The publisher decides what belongs to the document and what advances its history. Use `previous: null` only when the decision is known to be first. If the predecessor is unknown, omit `publication`, not `previous`. Text remains reviewable without history evidence.

### Publish figures and accept image feedback

Capture each source before appending the entry that requests review. For an explicit workspace-relative file, call `saveWorkspaceSnapshot(tx, conversationId, "figures/chart.png", "image/png")` from `tau`. It reads from the conversation's configured working directory without following symlinks and returns `{id,size}`. For bytes your extension already owns, use `saveProjectSnapshot(tx, "image/png", bytes)`, which returns the ID. Put `![Chart](attachment:<id>)` in the entry's text. Clients resolve the ID in this project. A later revision may capture new bytes; reading an old revision never needs the source file. Do not publish an entry if a requested capture fails.

A workflow that handles screenshots may set `annotationImages: true` on its `request(tx, draft)`. Leave it absent for decisions that only consume text. Each answered annotation carries its own ordered `attachments?: {id,name}[]`. The name is a display label, not a host path. An ending choice may retain notes without starting another model turn; tell the reviewer which choices send them.

Use `await withAnnotationImages(tx, prompt, answered.annotations)` as the next submission's `content`. Include the numbered notes and any quoted passages in `prompt`. The helper preserves text-only input or adds a caption and real PNG image block for every reference. To handle bytes yourself, `await readProjectSnapshot(tx, id)` returns `{mimeType,bytes}`. Before dispatch, check the actual recipient with `runtime.models.getModel(provider, modelId)?.input.includes("image")`; `annotationImages` declares workflow support, not provider support. W1 reports an incompatible or unknown recipient in the decision's continuation fault. Select a vision-capable role model and resend the same answer. Catalog metadata cannot guarantee a provider accepts the request at generation time.

### Make decisions and tasks recoverable

Offer an ending choice on every decision because stopping a conversation leaves its open decisions in place. Deduplicate continuation effects by decision ID and check that the workflow still expects that decision. A replacement `then` task has a new task ID. Commit cancellation before stopping agents because a crash between stops can leave work partly cancelled.

Commit a changed checkpoint before waiting in memory. Repeated interruptions without durable progress can fault a task. For work that waits beyond an agent run, call `tx.createTask` in a commit with the task and input. Pass an options object containing `ownership: { kind: "conversation" }`, `conversationId`, and `background: true`. The task survives a stop, and the conversation can become idle while the work waits.

### Keep options valid across phases

Read options at use and persist the values that external effects depend on because options can change between phases. Give added options defaults so existing tasks do not fault when `read` finds an incomplete options document. Reconfigure existing roles from current options before submitting to them. Changing options does not update their stored settings.

### Create and submit to conversations in order

When updating an extension from pi-durable 1.5.2, rename `submit(tx, draft)` to `admit(tx, draft)` and import `hookTask` instead of `runEndTask` from `tau/durable`. Outside a transaction, keep using `submit(draft, context)`.

Build submissions from stored causes and use the cause ID as `requestId`. A rerun must not submit different or duplicate input. Name a newly dispatched conversation in its event so clients have its ID to join the agent.

Create and configure a conversation in one commit, then submit its first input in a later commit. Submission cannot follow the conversation table write in the same commit. To submit to an existing role, obtain its handle before the commit, then configure it before submitting:

```ts
const handle = await runtime.conversation(conversationId, context);
await runtime.commit(async tx => {
	await configure(tx, conversationId, modelChoice(model));
	await handle?.admit(tx, { type: "input", content, requestId: causeId });
}, context);
```

## Record metrics

In a tool or task phase, use `context.telemetry.metrics` to record measurements. Use `defineTelemetrySchema` to describe your metrics and spans, and export the schema as `telemetry` so clients can discover it. Each metric and span name starts with the extension name followed by a dot.

```ts
import {
	createTypedMetrics,
	defineTelemetrySchema,
	NOOP_TELEMETRY_METRICS,
} from "tau/telemetry";

const schema = defineTelemetrySchema({
	version: 1,
	spans: {},
	metrics: {
		"example.review.loops": {
			kind: "counter",
			description: "Completed review loops.",
			attributes: {},
		},
	},
});
export { schema as telemetry };
```

In the phase, use `createTypedMetrics` to type-check the metric name and attributes. `NOOP_TELEMETRY_METRICS` lets the same code run when recording is unavailable.

```ts
const metrics = createTypedMetrics(
	context.telemetry.metrics ?? NOOP_TELEMETRY_METRICS,
	[schema],
);
metrics.counter("example.review.loops").add(1);
```

Record only finite measurements. Use metric attributes with few distinct values, such as an outcome or choice. Put IDs on spans with `context.telemetry.setAttributes` instead of making a metric series for each ID.

Record after the commit that makes the fact true returns. If a replay finds that the change already landed, skip the sample. This records each sample at most once. A crash between the commit and recording can lose the sample.

To measure the cost of a unit of work, read `UsageDoc` from `tau/durable` for each conversation in that unit. Sum the `cost.total` values in the documents' `models` and `tools` buckets.

## Write a workflow

Create a folder named `example` and add the files below. The model calls the `publish` tool, which requests a decision and creates a role. A human answers through a client and the host. The store creates the `recordAnswer` task, which records the choice in the `ReviewState` conversation document if the decision is still current.

The diagram shows how the example moves from the model's call to a recorded answer.

```mermaid
flowchart TB
    model["Model"] -->|calls| publish["publish"]
    publish -->|creates| role["Role"]
    publish -->|request| decision["Decision"]
    decision -->|"accepted answer through host"| record["recordAnswer task"]
    record -->|"records choice if current"| state["ReviewState"]
```

1. Create `package.json` with the package metadata below.
2. Create `agent.md` with the agent's instructions.
3. Create `index.ts` with the extension, its options, and its workflow entry.

`package.json`:

```json
{
	"name": "tau-example",
	"private": true,
	"type": "module"
}
```

`agent.md`:

```md
Use the publish tool when asked to request a review.
```

`index.ts`:

```ts
import {
	decision,
	emit,
	modelChoice,
	options as defineOptions,
	prose,
	request,
	role,
	type DecisionId,
	type DecisionInput,
	type EventData,
} from "tau";
import {
	defineDoc,
	defineEntry,
	defineExtension,
	defineTask,
	defineTool,
	type EntryId,
	type Tx,
} from "tau/durable";
import { obj, str } from "tau/schema";

type Choice = "approve" | "cancel";
export const ReviewState = defineDoc<{
	receipts: Record<string, EntryId>;
	open?: DecisionId;
	answers: Record<string, Choice>;
}>({
	kind: "example.review-state",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ receipts: {}, answers: {} }),
	checkpointWhen: () => false,
});
const Basis = defineEntry<{ text: string }>("example.basis");
const Published = defineEntry<EventData>("example.published");

const publish = defineTool({
	name: "publish",
	description: "Ask the human to review text.",
	parameters: obj({ text: str() }),
	callers: ["model"],
	executionMode: "sequential",
	replay: "safe",
	execute: async (args, api, context) => {
		const basisId = await api.commit(async tx => {
			const reviewState = await tx.doc(ReviewState, api.conversationId);
			const receipt = reviewState.receipts[api.taskId];
			if (receipt !== undefined) return receipt;

			const settings = await options.read(tx);
			const roleId = await role(
				tx,
				{
					...modelChoice(settings.model),
					extensions: [extension],
					tools: [publish],
					instructions,
				},
				{ kind: "ownerless" },
			);
			const basis = await tx.appendEntry(Basis, api.conversationId, {
				data: { text: args.text },
			});
			const reviewDecision = await request(tx, {
				subject: `example:${api.conversationId}`,
				title: "Review",
				basis,
				choices: ["approve", "cancel"],
				conversation: api.conversationId,
				then: recordAnswer,
				requestedAt: api.now(),
			});
			reviewState.open = reviewDecision.id;
			reviewState.receipts[api.taskId] = basis.id;
			await emit(tx, Published, {
				text: `Review requested. Agent ${roleId} created.`,
				at: api.now(),
				conversation: roleId,
			});
			return basis.id;
		}, context);
		return { output: [{ type: "text", text: `Published ${basisId}.` }] };
	},
});

const recordAnswer = defineTask<DecisionInput<Choice>, { phase: "record" }, null>({
	name: "example.record-answer",
	version: 1,
	initial: () => ({ phase: "record" }),
	phases: {
		record: (task, runtime, context) => runtime.commit(async tx => {
			const reviewDecision = await decision(tx, task.input.decision);
			const reviewState = await tx.doc(ReviewState, runtime.conversationId);
			if (
				reviewDecision?.status === "answered" &&
				reviewDecision.choice === task.input.choice &&
				reviewState.open === reviewDecision.id &&
				!reviewState.answers[reviewDecision.id]
			) {
				reviewState.answers[reviewDecision.id] = task.input.choice;
				delete reviewState.open;
			}
			return {
				status: "terminal",
				outcome: { status: "completed", result: null },
			};
		}, context),
	},
	abort: (_task, runtime, context) => runtime.commit(() => ({
		status: "terminal",
		outcome: { status: "aborted" },
	}), context),
});

export const extension = defineExtension({
	name: "example",
	tools: [publish],
	tasks: [recordAnswer],
});
export const options = defineOptions("example", obj({
	model: str({ format: "model" }),
}));
const instructions = prose(import.meta.dirname, "agent.md", [])({});

export async function entry(tx: Tx) {
	const settings = await options.read(tx);
	return {
		...modelChoice(settings.model),
		extensions: [extension],
		tools: [publish],
		instructions,
	};
}
```

For an open role and separate closed roles, see [W1](../extensions/w1/README.md). [W2](../extensions/w2/README.md) uses a background timer and scoring.

A timer phase calls `runtime.sleepUntil(deadline, nextCheckpoint, context)` and returns immediately. A versioned task can provide `migrate(input, checkpoint, fromVersion)` returning `{ input, checkpoint }`.

## Test without a server

Add the files below to the `example` folder, then run the test:

1. Build Tau with `nix build` from the repository. The build supplies `tau` and its dependencies.
2. Link the build's `result/lib/tau/node_modules` into the example folder as `node_modules`.
3. With Node 24, run `./node_modules/.bin/tsc -p .` in the example folder.
4. Run `node --test example.test.ts` in the same folder.

The test resumes the scheduler and uses `fauxAnswer` to supply the human answer.

`tsconfig.json`:

```json
{
	"compilerOptions": {
		"target": "ES2023",
		"module": "NodeNext",
		"moduleResolution": "NodeNext",
		"strict": true,
		"noEmit": true,
		"allowImportingTsExtensions": true,
		"erasableSyntaxOnly": true,
		"skipLibCheck": true,
		"types": ["node"]
	},
	"include": ["*.ts"]
}
```

`example.test.ts`:

```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { decision } from "tau";
import { BACKGROUND_CONTEXT as context } from "tau/chord";
import { configure, createRegistry, MemoryStorage } from "tau/durable";
import {
	createModels,
	fauxAnswer,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	openStore,
} from "tau/testing";
import { ReviewState, entry, extension, options } from "./index.ts";

test("publish and answer", async () => {
	const registry = createRegistry();
	registry.install(extension);
	const provider = fauxProvider();
	const models = createModels();
	models.setProvider(provider.provider);
	const store = await openStore(new MemoryStorage(), { registry, models }, context);
	const harness = store.harness;

	await harness.commit(tx => options.set(tx, { model: "faux/faux-1" }), context);
	const root = await harness.root(context);
	await harness.commit(async tx => configure(tx, root.id, await entry(tx)), context);
	harness.resume();

	provider.setResponses([
		fauxAssistantMessage(
			[fauxToolCall("publish", { text: "Review this" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("done"),
	]);
	const submission = await root.submit({ type: "input", content: "publish" }, context);
	await submission.wait(context);
	await root.waitForIdle(context);

	const decisionId = await harness.commit(
		async tx => (await tx.doc(ReviewState, root.id)).open,
		context,
	);
	assert.ok(decisionId);
	const reviewDecision = await harness.commit(tx => decision(tx, decisionId), context);
	assert.ok(reviewDecision);
	const answer = await fauxAnswer(
		store,
		reviewDecision.id,
		{
			basis: reviewDecision.basis,
			choice: "approve",
			annotations: [],
		},
		context,
	);
	assert.ok(answer.kind === "answered");

	await harness.waitForTask(answer.decision.continuation, context);
	const recordedAnswer = await harness.commit(
		async tx => (await tx.doc(ReviewState, root.id)).answers[reviewDecision.id],
		context,
	);
	assert.equal(recordedAnswer, "approve");
});
```

## Load and reload

The server scans `~/.tau/extensions/` at startup. It ignores hidden entries and `node_modules`. It also skips entries with [reserved built-in names](#reserved-names) before resolving or importing them. Each remaining visible entry must resolve to a distinct folder with `index.ts`. The loader rejects JavaScript files outside `node_modules`, bad imports, invalid module shapes, mismatched names, invalid options, invalid or conflicting providers, and conflicting tasks. An extension supplies its own npm dependencies. The loader aliases Tau imports to the server's package.

The loader checks the [chat provider fields](#add-a-model-provider) before installation. Extensions are [trusted code](design.md#limits). A provider that throws at runtime can still fail requests that reach it.

The server reports each failure on standard error as `tau: extension NAME [STAGE]: MESSAGE`, with an optional path after the name. A failed extension does not prevent the server or other extensions from starting.

After an extension changes, `tau extension reload` reloads extensions on a running server in this order:

1. The server scans and imports the folders, then combines them with the loaded extensions. A missing folder keeps its loaded extension.
2. It checks the proposed extensions in a scratch registry and checks task compatibility.
3. If a scan, load, or compatibility check fails, it refuses the entire reload before publishing the proposed extensions.
4. Otherwise, it updates the server's model providers, publishes the extensions to open projects, and rebuilds their defaults. It returns extensions, task warnings, and skipped projects.

Reload refuses duplicate task names, dropped task kinds, lower task versions, and phases removed without a version increase. An in-flight tool call or task phase finishes with its old code. A waiting task uses new code when it wakes. An existing conversation keeps its stored instructions. New conversations use the new instructions.

A task with a higher installed version uses `migrate` when next reserved. Without a migration, the task blocks. Task warnings name the project, task, kind, conversation, stored and installed versions, and blocked or migration-needed status. Reservation failures print `migration_failed` or `task_outdated`. Missing task definitions do not appear in migration warnings. The project's `missing` list names absent extensions. If publication fails partway, the server stops and requires a restart rather than rolling back.

The command prints `added`, `replaced`, or `kept` for each extension, task warnings, skipped projects, and totals. Exit status 0 means applied without kept extensions, task warnings, or skipped projects. Exit status 3 means applied with at least one of those. Status 1 means a refusal, a restart requirement, or another error. Status 2 means invalid usage. Changes to the server itself require a restart.

The diagram shows how the scan, scratch registry, and task checks lead to publication or refusal, including a publication failure.

```mermaid
flowchart TB
    scan["Scan, import, and combine extensions"] --> check{"Scan, load, and task checks pass?"}
    check -->|No| refused["Refuse reload before publication"]
    check -->|Yes| publish["Publish to open projects and rebuild defaults"]
    publish -->|Success| applied["Return results"]
    publish -->|"Failure partway"| stop["Stop server and require restart"]
```

## Reserved names

The built-in registry reserves the extension names `system-prompt`, `coding-tools`, `codemode`, `agents-md`, `memory`, and `tau-dispatch`. Project bindings ignore these names when listing, comparing, adding, or removing selections. At startup and reload, Tau reports same-named installation entries on the server's standard error without resolving, importing, or modifying them. A skipped entry does not fail reload.

An extension that registers the task kind `tau.deliver` or a tool named `send`, `destinations`, `workflow_records`, or `project_observations` is rejected at the install stage even if it is not selected in a project. These are load failures, not skipped folders. Other tool name collisions follow the [normal selection rule](design.md#clients-and-extensions).

Memory no longer needs an installation. After upgrading, even projects that never installed Memory give default agents access to [local history](memory.md#what-is-visible). Remove the obsolete `~/.tau/extensions/memory` symlink if present, not its target. If you installed a folder there instead, move it out of the extensions directory. No project rebind or transcript migration is needed.

## Install an extension

To install an extension from another repository:

1. Choose a name that matches `^[a-z0-9][a-z0-9-]{0,62}$` and is not [reserved](#reserved-names).
2. Place or symlink the extension folder at `~/.tau/extensions/<name>/`, with `index.ts` and its dependencies at the folder root.

To install a sample from this repository:

1. From the development shell, run the command below to list the samples.
2. Add new extension files to Git before installation. The flake sees only tracked files.
3. Pass a sample name to the same command and use the home that the server uses. Omit `--home` to use `~/.tau`.

```sh
install-extension --home /tmp/tau-example/.tau
```

The installer builds a source snapshot and links it at `<home>/extensions/<name>`. The link is a Nix garbage-collection root. The snapshot prevents unfinished source edits from reaching a running server.

If a server runs on that home, the installer requests a reload. If the server refuses, the installer restores the previous link or removes the new link. Without a server, the extension loads at the next start.
