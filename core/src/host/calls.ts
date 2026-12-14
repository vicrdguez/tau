import { scheduler } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { WatchHandle } from "@earendil-works/chord/watch";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { AI_TELEMETRY_SCHEMA } from "@earendil-works/pi-ai/models";
import {
	AgentDoc,
	type Conversation,
	ConversationBusy,
	type ConversationId,
	ConversationIdle,
	type ConversationWindow,
	type Cursor,
	configure,
	DURABLE_TELEMETRY_SCHEMA,
	type EntryId,
	type EntryQuery,
	LiveDoc,
	type LiveState,
	type ModelRef,
	type ScanOrder,
	StorageRequestError,
	type SubmissionDraft,
} from "@earendil-works/pi-durable";
import {
	arr,
	bool,
	compile,
	int,
	lit,
	map,
	num,
	obj,
	oneOf,
	opt,
	type Schema,
	str,
	union,
	unknown,
} from "@earendil-works/pi-schema";
import { answer, renameConversation } from "../store/host.js";
import { conversationName, type DecisionId, decision } from "../store/index.js";
import {
	attachmentRefs,
	decodeUpload,
	fetchSnapshot,
	namedBlocks,
	snapshotId,
} from "./attachments.js";
import { type Catalogue, withRequiredBuiltIns } from "./catalogue.js";
import {
	decodeCursor,
	encodeCursor,
	telemetryBounds,
	traceFilters,
} from "./cursors.js";
import type { Devices } from "./devices.js";
import { type Positions, scanFaults } from "./faults.js";
import { watchInbox } from "./inbox.js";
import { modelRef, thinkingLevels } from "./model-choice.js";
import { watchNamed } from "./named-view.js";
import { hasModel } from "./options.js";
import { type OpenProject, PROJECT, type Projects } from "./projects.js";
import { type Outcome, refuse } from "./refusals.js";
import type { StructuralQueue } from "./structural.js";
import { TAU_TELEMETRY_SCHEMA, type Telemetry } from "./telemetry.js";

/** What every call reaches, bound once when the server starts. */
export type Host = {
	readonly projects: Projects;
	readonly devices: Devices;
	readonly structural: StructuralQueue;
	readonly models: () => Models;
	readonly excludesModel: (ref: string) => boolean;
};
type Run<T, R> = (host: Host, device: string, input: T) => Promise<Outcome<R>>;
export type Call =
	| { readonly stream: false; dispatch: Run<unknown, unknown> }
	| { readonly stream: true; dispatch: Run<unknown, WatchHandle<JsonValue>> };

function checked<T, R>(schema: Schema<T>, run: Run<T, R>): Run<unknown, R> {
	const validator = compile(schema);
	return async (host, device, body) => {
		const parsed = validator.validate(body);
		if (!parsed.ok)
			return refuse("bad_request", "The body does not fit the call.", {
				errors: parsed.errors,
			});
		try {
			return await run(host, device, parsed.value as T);
		} catch (error) {
			if (
				error instanceof StorageRequestError &&
				(error.message === "Invalid storage cursor" ||
					error.message.startsWith("The cursor continues a "))
			)
				return badCursor();
			throw error;
		}
	};
}
function inProject<T extends { project: string }, R>(
	run: (
		host: Host,
		device: string,
		input: T,
		open: OpenProject,
	) => Promise<Outcome<R>>,
): Run<T, R> {
	return async (host, device, input) => {
		const open = host.projects.get(input.project);
		return open === undefined
			? refuse("unknown_project", `No project is named ${input.project}.`)
			: run(host, device, input, open);
	};
}
function inTelemetry<T extends { project: string }, R>(
	run: (input: T, adapter: Telemetry["adapter"]) => Promise<Outcome<R>>,
): Run<T, R> {
	return inProject(async (_host, _device, input, { telemetry }) =>
		telemetry === undefined
			? refuse(
					"telemetry_unavailable",
					`Telemetry is unavailable in ${input.project}.`,
				)
			: run(input, telemetry.adapter),
	);
}

const unary = <T, R>(schema: Schema<T>, run: Run<T, R>): Call => ({
	stream: false,
	dispatch: checked(schema, run),
});
function structural<T, R>(
	schema: Schema<T>,
	run: (
		host: Host,
		device: string,
		input: T,
		catalogue: Catalogue,
	) => Promise<Outcome<R>>,
): Call {
	return unary(schema, (host, device, input) =>
		host.structural.run(() =>
			run(host, device, input, host.projects.catalogue),
		),
	);
}
function structuralProject<T extends { project: string }, R>(
	schema: Schema<T>,
	run: (
		host: Host,
		device: string,
		input: T,
		open: OpenProject,
		catalogue: Catalogue,
	) => Promise<Outcome<R>>,
): Call {
	return structural(schema, (host, device, input, catalogue) =>
		inProject((host, device, input: T, open) =>
			run(host, device, input, open, catalogue),
		)(host, device, input),
	);
}
const stream = <T>(
	schema: Schema<T>,
	run: Run<T, WatchHandle<JsonValue>>,
): Call => ({
	stream: true,
	dispatch: checked(schema, run),
});
function inConversation<T extends { project: string; conversation: number }, R>(
	writes: boolean,
	run: (
		host: Host,
		device: string,
		input: T,
		conversation: Conversation,
		open: OpenProject,
	) => Promise<Outcome<R>>,
): Run<T, R> {
	return inProject(async (host, device, input, open) => {
		if (writes && input.conversation === open.log)
			return refuse("event_log", "This call cannot change the event log.");
		const conversation = await open.store.harness.conversation(
			input.conversation as ConversationId,
			context,
		);
		return conversation === undefined
			? refuse(
					"unknown_conversation",
					`${input.project} has no conversation ${input.conversation}.`,
				)
			: run(host, device, input, conversation, open);
	});
}
const resumeWindow = (
	after: number | undefined,
): ConversationWindow | undefined =>
	after === undefined ? undefined : { from: (after + 1) as EntryId };
const watchOf = async (
	open: OpenProject,
	conversation: Conversation,
	window: ConversationWindow | undefined,
): Promise<Outcome<WatchHandle<JsonValue>>> => {
	const watch =
		conversation.id === open.log
			? await conversation.watch(context, window)
			: await watchNamed(open.store.harness, conversation.id, window);
	return { result: watch as unknown as WatchHandle<JsonValue> };
};
const page = <T>(
	items: T[],
	next: string | undefined,
): { items: T[]; next?: string } =>
	next === undefined ? { items } : { items, next };
const badCursor = () =>
	refuse("bad_cursor", "This cursor was not made by this call.");
const modelRefreshFailed = () =>
	refuse("model_refresh_failed", "Could not refresh models. Try again later.");
const hasImageInput = (model: Model<Api> | undefined) =>
	model?.input.includes("image") === true;
const DEFAULT_LIMIT = 50;
const SUMMARY_BATCH_SIZE = 100;

function modelSummary(
	models: Models,
	assignment: ModelRef | undefined,
	sample: LiveState["contextUsage"],
) {
	if (assignment === undefined) return {};
	const { provider, modelId } = assignment;
	const model = `${provider}/${modelId}`;
	const windowTokens = models.getModel(provider, modelId)?.contextWindow;
	if (
		windowTokens === undefined ||
		!Number.isSafeInteger(windowTokens) ||
		windowTokens <= 0
	)
		return { model };
	const valid =
		sample?.model === model &&
		Number.isSafeInteger(sample.tokens) &&
		sample.tokens > 0 &&
		typeof sample.estimated === "boolean";
	return {
		model,
		contextUsage: valid
			? { windowTokens, usedTokens: sample.tokens, estimated: sample.estimated }
			: { windowTokens },
	};
}

const project = str({ pattern: PROJECT });
const requestIdSchema = str({
	minLength: 1,
	pattern: String.raw`^[^\u0000\uD800-\uDFFF]*$`,
});
const id = int({ minimum: 1 });
const cursor = opt(str());
const limit = opt(int({ minimum: 1 }));

let historyTurn = Promise.resolve();
function nextHistoryTurn(): Promise<void> {
	// Chain only the yield; the store still owns session ordering.
	historyTurn = historyTurn.then(
		() => new Promise<void>((resolve) => setImmediate(resolve)),
	);
	return historyTurn;
}

// The one list of calls. HTTP routes and `unknown_call` both read its keys.
export const calls: Readonly<Record<string, Call>> = {
	extensions: unary(obj({}), async (host) => ({
		result: {
			items: host.projects.catalogue.entries().map(([name, { module }]) => ({
				name,
				workflow: module.entry !== undefined,
				...(module.options === undefined
					? {}
					: { schema: module.options.schema }),
			})),
		},
	})),
	models: unary(
		obj({ refresh: opt(bool()) }),
		async (host, _device, { refresh }) => {
			try {
				const models = host.models();
				if (refresh) {
					const { aborted, errors } = await models.refresh({
						allowNetwork: true,
						force: true,
					});
					if (aborted || errors.size > 0) return modelRefreshFailed();
				}
				const items = (await models.getAvailable()).flatMap((model) => {
					const ref = `${model.provider}/${model.id}`;
					if (host.excludesModel(ref)) return [];
					return [
						{
							model: ref,
							name: model.name,
							...(hasImageInput(models.getModel(model.provider, model.id))
								? { imageInput: true }
								: {}),
						},
					];
				});
				return { result: { items } };
			} catch (error) {
				if (refresh) return modelRefreshFailed();
				throw error;
			}
		},
	),
	projects: unary(obj({}), async (host) => ({
		result: { items: host.projects.list() },
	})),
	bind: structural(
		obj({ project, workdir: str({ pattern: "^/" }), extensions: arr(str()) }),
		(host, _device, input, catalogue) => host.projects.bind(input, catalogue),
	),
	addExtensions: structuralProject(
		obj({ project, extensions: arr(str()) }),
		async (host, _device, input, _open, catalogue) => ({
			result: {
				project: await host.projects.addExtensions(
					input.project,
					input.extensions,
					catalogue,
				),
			},
		}),
	),
	removeExtensions: structuralProject(
		obj({ project, extensions: arr(str()) }),
		async (host, _device, input, _open, catalogue) => ({
			result: {
				project: await host.projects.removeExtensions(
					input.project,
					input.extensions,
					catalogue,
				),
			},
		}),
	),
	options: structuralProject(
		obj({ project }),
		async (_host, _device, _input, open, catalogue) => {
			const items = await open.store.harness.commit(async (tx) => {
				const views = [];
				for (const name of open.record.extensions) {
					const options = catalogue.get(name)?.options;
					if (options === undefined) continue;
					views.push({
						extension: name,
						schema: options.schema,
						...(await options.view(tx)),
					});
				}
				return views;
			}, context);
			return { result: { items } };
		},
	),
	setOptions: structuralProject(
		obj({ project, extension: str(), patch: map(unknown()) }),
		async (_host, _device, input, open, catalogue) => {
			const name = input.extension;
			if (
				!open.record.extensions.includes(name) ||
				catalogue.get(name) === undefined
			)
				return refuse(
					"extension_not_loaded",
					`${input.project} has no extension ${name}.`,
				);
			const options = catalogue.get(name)?.options;
			if (options === undefined)
				return refuse("bad_options", `${name} has no options.`, {
					errors: [
						{ path: "", keyword: "options", message: `${name} has no options` },
					],
				});
			const patched = await open.store.harness.commit(
				(tx) => options.patch(tx, input.patch),
				context,
			);
			return "errors" in patched
				? refuse("bad_options", `The options of ${name} do not fit.`, {
						errors: patched.errors,
					})
				: { result: patched };
		},
	),
	create: structuralProject(
		union([obj({ project, workflow: str() }), obj({ project, model: str() })]),
		async (host, _device, input, open, catalogue) => {
			const { harness } = open.store;
			const cwd = open.record.workdir;
			if ("model" in input) {
				const model = modelRef(input.model);
				if (model === undefined || !hasModel(host.models, model))
					return refuse(
						"unknown_model",
						`This server has no model ${input.model}.`,
					);
				const conversation = await harness.commit(async (tx) => {
					const created = await tx.createConversation({
						ownership: { kind: "ownerless" },
					});
					await configure(tx, created.id, withRequiredBuiltIns({ cwd, model }));
					return created.id;
				}, context);
				return { result: { conversation } };
			}
			const name = input.workflow;
			const module = catalogue.get(name)?.module;
			if (!open.record.extensions.includes(name))
				return refuse(
					"not_a_workflow",
					`${input.project} has no workflow ${name}.`,
				);
			if (module === undefined)
				return refuse(
					"extension_not_loaded",
					`This server has no code for ${name}.`,
				);
			const entry = module.entry;
			if (entry === undefined)
				return refuse("not_a_workflow", `${name} is not a workflow.`);
			const options = catalogue.get(name)?.options;
			return harness.commit(async (tx) => {
				const errors =
					options === undefined ? [] : (await options.view(tx)).errors;
				if (errors.length > 0)
					return refuse(
						"options_invalid",
						`The options of ${name} are not all set.`,
						{
							errors,
						},
					);
				const created = await tx.createConversation({
					ownership: { kind: "ownerless" },
				});
				const change = typeof entry === "function" ? await entry(tx) : entry;
				await configure(
					tx,
					created.id,
					withRequiredBuiltIns({ cwd, ...change }),
				);
				return { result: { conversation: created.id } };
			}, context);
		},
	),
	conversations: unary(
		obj({ project, cursor, limit }),
		inProject(async (host, _device, input, open) => {
			const { harness } = open.store;
			let position: Cursor | undefined;
			if (input.cursor !== undefined) {
				const decoded = decodeCursor(
					input.cursor,
					"conversations",
					input.project,
				);
				if (decoded === undefined) return badCursor();
				position = decoded.position as Cursor;
			}
			const scanned = await harness.commit(
				(tx) =>
					tx.scanConversations({}, input.limit ?? DEFAULT_LIMIT, position),
				context,
			);
			const models = host.models();
			const items = [];
			for (const record of scanned.items) {
				if (record.id === open.log) continue;
				// Yield between batches, not from the session line.
				if (items.length > 0 && items.length % SUMMARY_BATCH_SIZE === 0)
					await scheduler.yield();
				const [live, name, agent] = await Promise.all([
					harness.snapshot(LiveDoc, record.id, context),
					conversationName(harness, record.id, context),
					harness.snapshot(AgentDoc, record.id, context),
				]);
				const state =
					live?.run !== undefined
						? "running"
						: live?.runFailure !== undefined
							? "failed"
							: "idle";
				items.push({
					conversation: record.id,
					...(name === undefined ? {} : { name }),
					...(record.owner === undefined ? {} : { owner: record.owner }),
					state,
					thinkingLevel: agent?.thinkingLevel,
					runFailureReason:
						state === "failed" ? live?.runFailure?.reason : undefined,
					...modelSummary(models, agent?.model, live?.contextUsage),
				});
			}
			const next =
				scanned.next === undefined
					? undefined
					: encodeCursor("conversations", input.project, {}, scanned.next);
			return { result: page(items, next) };
		}),
	),
	rename: unary(
		obj({ project, conversation: id, name: str() }),
		inConversation(true, async (_host, _device, { name }, conversation) => {
			const renamed = await conversation.commit(
				(tx) => renameConversation(tx, conversation.id, name),
				context,
			);
			return renamed
				? { result: {} }
				: refuse("bad_request", "Invalid conversation name.", {
						errors: [
							{
								path: "/name",
								keyword: "name",
								message:
									"Use one nonblank line of at most 80 Unicode scalars without control characters.",
							},
						],
					});
		}),
	),
	open: stream(
		union([
			obj({ project, conversation: id, after: opt(int({ minimum: 0 })) }),
			obj({
				project,
				conversation: id,
				initialEntryLimit: int({ minimum: 0, maximum: 100 }),
			}),
		]),
		inConversation(false, (_host, _device, input, conversation, open) =>
			watchOf(
				open,
				conversation,
				"initialEntryLimit" in input
					? { initial: input.initialEntryLimit }
					: resumeWindow(input.after),
			),
		),
	),
	history: unary(
		obj({
			project,
			conversation: id,
			cursor,
			limit,
			minEntryId: opt(id),
			maxEntryId: opt(id),
			order: opt(oneOf(["ascending", "descending"])),
		}),
		inConversation(false, async (_host, _device, input, conversation) => {
			const asked = {
				conversation: input.conversation,
				minEntryId: input.minEntryId,
				maxEntryId: input.maxEntryId,
				order: input.order,
			};
			let query: Readonly<Record<string, unknown>> = asked;
			let position: Cursor | undefined;
			if (input.cursor !== undefined) {
				const decoded = decodeCursor(input.cursor, "history", input.project);
				if (
					decoded === undefined ||
					Object.entries(asked).some(
						([key, value]) =>
							value !== undefined && decoded.query[key] !== value,
					)
				)
					return badCursor();
				query = decoded.query;
				position = decoded.position as Cursor;
			}
			const bounds: Omit<EntryQuery, "conversationId"> = {
				...(typeof query.minEntryId === "number"
					? { minEntryId: query.minEntryId as EntryId }
					: {}),
				...(typeof query.maxEntryId === "number"
					? { maxEntryId: query.maxEntryId as EntryId }
					: {}),
				...(query.order === "ascending" || query.order === "descending"
					? { order: query.order as ScanOrder }
					: {}),
			};
			await nextHistoryTurn();
			const entries = await conversation.entries(
				bounds,
				input.limit ?? DEFAULT_LIMIT,
				position,
				context,
			);
			const next =
				entries.next === undefined
					? undefined
					: encodeCursor(
							"history",
							input.project,
							{ conversation: input.conversation, ...bounds },
							entries.next,
						);
			return { result: page([...entries.items], next) };
		}),
	),
	putAttachment: unary(
		obj({
			project,
			mimeType: oneOf(["image/png", "text/plain", "application/octet-stream"]),
			data: str(),
		}),
		inProject(async (_host, _device, input, open) => {
			const upload = await decodeUpload(input.mimeType, input.data, "/data");
			if ("refused" in upload) return upload;
			return { result: { id: await upload.result.publish(open.directory) } };
		}),
	),
	getAttachment: unary(
		obj({ project, id: snapshotId }),
		inProject(async (_host, _device, input, open) => {
			const read = await fetchSnapshot(open.directory, input.id, "/id");
			if ("refused" in read) return read;
			return {
				result: {
					mimeType: read.result.mimeType,
					data: read.result.bytes.toString("base64"),
				},
			};
		}),
	),
	input: unary(
		obj({
			project,
			conversation: id,
			text: str(),
			attachments: opt(attachmentRefs),
			image: opt(
				obj({ mimeType: lit("image/png"), data: str({ minLength: 1 }) }),
			),
			requestId: requestIdSchema,
			whenBusy: opt(oneOf(["steer", "followUp"])),
			whenIdle: opt(oneOf(["reject"])),
		}),
		inConversation(true, async (host, device, input, conversation, open) => {
			const requestId = `client:${device}:${input.requestId}`;
			const draft = {
				type: "input",
				content: input.text,
				requestId,
				...(input.whenBusy === undefined ? {} : { whenBusy: input.whenBusy }),
				...(input.whenIdle === undefined ? {} : { whenIdle: input.whenIdle }),
			} satisfies SubmissionDraft;
			try {
				if (input.image === undefined && !input.attachments?.length) {
					const submission = await conversation.submit(draft, context);
					const { id, ...record } = await submission.status(context);
					return { result: { submission: { id, ...record } } };
				}

				const { image } = input;
				const inline =
					image === undefined
						? undefined
						: await decodeUpload(image.mimeType, image.data, "/image/data");
				if (inline !== undefined && "refused" in inline) return inline;
				const blocks = await namedBlocks(
					open.directory,
					input.attachments ?? [],
					inline?.result.size,
				);
				if ("refused" in blocks) return blocks;
				const hasImage =
					image !== undefined ||
					blocks.result.some((block) => block.type === "image");
				const admitted = await conversation.commit(async (tx) => {
					const previous = await tx.submissionByRequest(
						conversation.id,
						requestId,
					);
					if (previous === undefined && hasImage) {
						const { model } = await tx.doc(AgentDoc, conversation.id);
						const current =
							model === undefined
								? undefined
								: host.models().getModel(model.provider, model.modelId);
						if (!hasImageInput(current))
							return refuse(
								"image_unsupported",
								"This conversation's model does not accept images.",
							);
					}
					const id = await conversation.admit(tx, {
						...draft,
						content: [
							{ type: "text", text: input.text },
							...(image === undefined
								? []
								: [{ type: "image" as const, ...image }]),
							...blocks.result,
						],
					});
					if (previous === undefined && inline !== undefined)
						await inline.result.publish(open.directory);
					return { result: id };
				}, context);
				if ("refused" in admitted) return admitted;
				const submission = await open.store.harness.submission(
					admitted.result,
					context,
				);
				if (submission === undefined)
					throw new Error("The admitted submission could not be read.");
				const { id, ...record } = await submission.status(context);
				return { result: { submission: { id, ...record } } };
			} catch (error) {
				if (error instanceof ConversationIdle)
					return refuse("idle", "Nothing runs in this conversation.");
				throw error;
			}
		}),
	),
	continue: unary(
		obj({ project, conversation: id, requestId: requestIdSchema }),
		inConversation(true, async (_host, device, input, conversation) => {
			try {
				const submission = await conversation.submit(
					{
						type: "continue",
						requestId: `client:${device}:${input.requestId}`,
					},
					context,
				);
				return { result: { submission: await submission.status(context) } };
			} catch (error) {
				if (error instanceof ConversationBusy)
					return refuse("busy", "A run is working in this conversation.");
				throw error;
			}
		}),
	),
	stop: unary(
		obj({ project, conversation: id }),
		inConversation(true, async (_host, _device, _input, conversation) => {
			await conversation.abort(context);
			return { result: {} };
		}),
	),
	setModel: unary(
		obj({
			project,
			conversation: id,
			model: str(),
			thinkingLevel: opt(oneOf(thinkingLevels)),
		}),
		inConversation(true, async (host, _device, input, conversation) => {
			const model = modelRef(input.model);
			if (model === undefined || !hasModel(host.models, model))
				return refuse(
					"unknown_model",
					`This server has no model ${input.model}.`,
				);
			await conversation.configure(
				{
					model,
					...(input.thinkingLevel === undefined
						? {}
						: { thinkingLevel: input.thinkingLevel }),
				},
				context,
			);
			return { result: {} };
		}),
	),
	inbox: stream(obj({}), (host) =>
		host.structural.run(async () => ({
			result: await watchInbox(host.projects),
		})),
	),
	decision: unary(
		obj({ project, decision: str() }),
		inProject(async (_host, _device, input, open) => {
			const { harness } = open.store;
			const found = await harness.commit(async (tx) => {
				const record = await decision(tx, input.decision as DecisionId);
				if (record === undefined) return undefined;
				const data = (await tx.entry(record.basis))?.data as
					| { text?: unknown }
					| undefined;
				return {
					record,
					text: typeof data?.text === "string" ? data.text : "",
				};
			}, context);
			if (found === undefined)
				return refuse(
					"unknown_decision",
					`${input.project} has no decision ${input.decision}.`,
				);
			const then =
				found.record.status === "answered"
					? (await harness.getTask(found.record.continuation, context))?.state
					: undefined;
			return {
				result: {
					decision: found.record,
					text: found.text,
					...(then === undefined ? {} : { then }),
				},
			};
		}),
	),
	answer: unary(
		obj({
			project,
			decision: str(),
			basis: id,
			choice: str(),
			annotations: arr(
				obj({
					text: str(),
					range: opt(obj({ start: num(), end: num() })),
					attachments: opt(attachmentRefs),
				}),
			),
		}),
		inProject(async (_host, device, input, open) => {
			const answered = await answer(
				open.store,
				input.decision as DecisionId,
				{
					basis: input.basis as EntryId,
					choice: input.choice,
					annotations: input.annotations,
				},
				device,
				context,
			);
			if (answered.kind === "answered" && !answered.repeated)
				open.telemetry?.recordAnswer(answered.decision);
			return answered.kind === "answered"
				? {
						result: {
							decision: answered.decision,
							repeated: answered.repeated,
						},
					}
				: { refused: answered.refusal };
		}),
	),
	timeline: stream(
		obj({ project, after: opt(int({ minimum: 0 })) }),
		inProject(async (_host, _device, input, open) => {
			const log = await open.store.harness.conversation(open.log, context);
			if (log === undefined)
				throw new Error(`${input.project} has lost its event log`);
			return watchOf(open, log, resumeWindow(input.after));
		}),
	),
	telemetry: unary(obj({}), async (host) => ({
		result: {
			items: [
				{ source: "pi-durable", schema: DURABLE_TELEMETRY_SCHEMA },
				{ source: "pi-ai", schema: AI_TELEMETRY_SCHEMA },
				{ source: "tau", schema: TAU_TELEMETRY_SCHEMA },
				...host.projects.catalogue
					.entries()
					.flatMap(([source, { module }]) =>
						module.telemetry === undefined
							? []
							: [{ source, schema: module.telemetry }],
					),
			],
		},
	})),
	metrics: unary(
		obj({ project, name: str(), ...telemetryBounds }),
		inTelemetry(async ({ project: _project, ...query }, adapter) => ({
			result: { items: await adapter.findMetrics(query) },
		})),
	),
	traces: unary(
		obj({ project, cursor, limit, ...traceFilters }),
		inTelemetry(async ({ project, cursor, limit, ...asked }, adapter) => {
			let query = asked;
			let position: string | undefined;
			if (cursor !== undefined) {
				const decoded = decodeCursor(cursor, "traces", project);
				if (
					decoded === undefined ||
					Object.entries(asked).some(
						([key, value]) =>
							value !== undefined &&
							!isDeepStrictEqual(value, decoded.query[key]),
					)
				)
					return badCursor();
				query = decoded.query as typeof asked;
				position = decoded.position as string;
			}
			const { errors, ...filters } = query;
			try {
				const found = await adapter.findTraces({
					...filters,
					limit: limit ?? DEFAULT_LIMIT,
					...(errors === true ? { errors } : {}),
					...(position === undefined ? {} : { cursor: position }),
				});
				const next =
					found.cursor === undefined
						? undefined
						: encodeCursor("traces", project, query, found.cursor);
				return { result: page([...found.traces], next) };
			} catch (error) {
				if (
					position !== undefined &&
					(error instanceof SyntaxError || error instanceof TypeError)
				)
					return badCursor();
				throw error;
			}
		}),
	),
	trace: unary(
		obj({ project, traceId: str() }),
		inTelemetry(async ({ project, traceId }, adapter) => {
			const trace = await adapter.getTrace(traceId);
			return trace === undefined
				? refuse("unknown_trace", `${project} has no trace ${traceId}.`)
				: { result: { trace } };
		}),
	),
	faults: unary(
		obj({ project, cursor, limit }),
		inProject(async (host, _device, input, open) => {
			let positions: Positions = {};
			if (input.cursor !== undefined) {
				const decoded = decodeCursor(input.cursor, "faults", input.project);
				if (decoded === undefined) return badCursor();
				positions = decoded.position as Positions;
			}
			const catalogue = host.projects.catalogue;
			const kinds = catalogue
				.selected(open.record.extensions)
				.flatMap(({ module }) =>
					(module.extension.tasks ?? []).map((task) => task.definition.name),
				);
			const scanned = await scanFaults(
				open,
				kinds,
				input.limit ?? DEFAULT_LIMIT,
				positions,
			);
			const more = kinds.some((kind) => scanned.positions[kind] !== null);
			const next = more
				? encodeCursor(
						"faults",
						input.project,
						{},
						scanned.positions as JsonValue,
					)
				: undefined;
			return { result: page(scanned.items, next) };
		}),
	),
};
