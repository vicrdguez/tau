import {
	type ConversationId,
	defineExtension,
	defineTool,
	type EntryId,
	type ToolExecutionApi,
	type Tx,
} from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { type DecisionId, decision, eventLog } from "../store/index.js";
import {
	type Answered,
	type History,
	list,
	read,
	readDecision,
	readers,
	search,
} from "./memory-history.js";
import type { Projects } from "./projects.js";
import { readBudget } from "./read-budget.js";

type Context = Parameters<ToolExecutionApi["commit"]>[1];
const id = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const position = int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

function positive(value: number) {
	if (!Number.isSafeInteger(value) || value < 1)
		throw new Error("ID must be a positive safe integer.");
	return value;
}

function offset(value: number | undefined) {
	if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
		throw new Error("Offset must be a nonnegative safe integer.");
	return value;
}

function decisionId(value: unknown): value is DecisionId {
	return typeof value === "string" && /^[^\0]+#[1-9]\d*$/u.test(value);
}

function history(
	commit: ToolExecutionApi["commit"],
	context: Context,
): History {
	const betweenPages = readBudget(context.abortSignal);
	async function scan<T>(change: (tx: Tx) => Promise<T>) {
		await betweenPages();
		return commit(change, context);
	}
	return {
		conversation: (id) => commit((tx) => tx.conversation(id), context),
		scanConversations: (...args) => scan((tx) => tx.scanConversations(...args)),
		scanEntries: (...args) => scan((tx) => tx.scanEntries(...args)),
		eventLog: () => commit(eventLog, context),
		answers: (limit, cursor) =>
			scan(async (tx) => {
				const page = await tx.scanTasks({ background: true }, limit, cursor);
				const items: Answered[] = [];
				for (const task of page.items) {
					const input = task.input;
					if (
						!input ||
						typeof input !== "object" ||
						Array.isArray(input) ||
						!decisionId(input.decision) ||
						typeof input.choice !== "string"
					)
						continue;
					const record = await decision(tx, input.decision);
					if (record?.status === "answered" && record.continuation === task.id)
						items.push(record);
				}
				return { items, next: page.next };
			}),
		async decision(id) {
			const { record, basis } = await commit(async (tx) => {
				const record = await decision(tx, id);
				return { record, basis: record && (await tx.entry(record.basis)) };
			}, context);
			if (!record) throw new Error("Decision not found.");
			if (!basis) throw new Error("Decision basis not found.");
			return { record, basis };
		},
	};
}

function output(text: string) {
	return { output: [{ type: "text" as const, text }] };
}

function page(value: object) {
	return output(JSON.stringify(value));
}

type ServerScope = {
	self: string;
	projects: Pick<Projects, "get">;
};

/** Replace the local registration only in the permanent chat's registry. */
export function scopedMemory(self: string, projects: ServerScope["projects"]) {
	return memoryExtension({ self, projects });
}

function memoryExtension(scope?: ServerScope) {
	const qualifier =
		scope === undefined
			? {}
			: { project: opt(str({ minLength: 1, maxLength: 63 })) };
	const scopeHelp =
		scope === undefined
			? ""
			: " Omit project for @tau itself, or specify a bound project name. Pass next unchanged to continue a scoped page.";

	async function inHistory(
		args: object,
		api: ToolExecutionApi,
		context: Context,
		readPage: (
			history: History,
			project: string | undefined,
			current?: ConversationId,
		) => Promise<object>,
	) {
		const requested = "project" in args ? args.project : undefined;
		if (
			requested !== undefined &&
			(scope === undefined || typeof requested !== "string")
		)
			throw new Error("Project qualification is only available in @tau.");
		async function readFrom(
			commit: ToolExecutionApi["commit"],
			project: string | undefined,
			current?: ConversationId,
		) {
			context.abortSignal?.throwIfAborted();
			const result = await readPage(history(commit, context), project, current);
			context.abortSignal?.throwIfAborted();
			return page(result);
		}
		const project = requested ?? scope?.self;
		if (project === undefined || project === scope?.self)
			return readFrom(api.commit.bind(api), project, api.conversationId);
		const open = scope?.projects.get(project);
		if (open === undefined)
			return {
				...output(`Project ${project} is not available.`),
				isError: true,
			};
		const commit: ToolExecutionApi["commit"] = async (change, c) => {
			try {
				return await open.store.harness.commit(change, c);
			} catch {
				c.abortSignal?.throwIfAborted();
				throw new Error("Could not read this project's memory.");
			}
		};
		return readFrom(commit, open.name);
	}

	const tools = [
		defineTool({
			name: readers.list,
			description:
				"List conversations newest first, with owner, fork point, opening words, current conversation when local, and event log." +
				(scopeHelp || " Pass nextBefore as before for more."),
			parameters: obj({ ...qualifier, before: opt(id) }),
			replay: "safe",
			async execute(args, api, context) {
				const { before } = args;
				return inHistory(args, api, context, (store, project, current) =>
					list(
						store,
						current,
						before === undefined
							? undefined
							: (positive(before) as ConversationId),
						project,
					),
				);
			},
		}),
		defineTool({
			name: readers.search,
			description:
				'Search readable history, including owner answers and entries before resets. All words and "quoted phrases" must match. Pass a hit\'s from directly to memory_read.' +
				(scopeHelp || " Pass nextBefore as before for older hits."),
			parameters: obj({
				...qualifier,
				query: str({ maxLength: 200 }),
				conversation: opt(id),
				before: opt(id),
			}),
			replay: "safe",
			async execute(args, api, context) {
				const { query, conversation, before } = args;
				return inHistory(args, api, context, (store, project) =>
					search(store, {
						project,
						query,
						conversation:
							conversation === undefined
								? undefined
								: (positive(conversation) as ConversationId),
						before:
							before === undefined ? undefined : (positive(before) as EntryId),
					}),
				);
			},
		}),
		defineTool({
			name: readers.read,
			description:
				"Read history from a conversation, optional entry and UTF-16 offset. Direction defaults to newer. With no entry, start at that direction's end of the conversation." +
				(scopeHelp || " Pass next unchanged to continue."),
			parameters: obj({
				...qualifier,
				conversation: id,
				entry: opt(id),
				offset: opt(position),
				direction: opt(oneOf(["newer", "older"])),
			}),
			replay: "safe",
			async execute(args, api, context) {
				if (args.entry === undefined && args.offset !== undefined)
					throw new Error("Offset requires entry.");
				return inHistory(args, api, context, (store, project) =>
					read(store, {
						project,
						conversation: positive(args.conversation) as ConversationId,
						entry:
							args.entry === undefined
								? undefined
								: (positive(args.entry) as EntryId),
						offset: offset(args.offset),
						direction: args.direction ?? "newer",
					}),
				);
			},
		}),
		defineTool({
			name: readers.decision,
			description:
				"Look up a decision by exact ID. Returns its status, actual basis address and recorded choice and notes if answered." +
				(scopeHelp || " Pass next unchanged for more text."),
			parameters: obj({
				...qualifier,
				id: str({ maxLength: 512 }),
				offset: opt(position),
			}),
			replay: "safe",
			async execute(args, api, context) {
				if (args.id.length > 512 || !decisionId(args.id))
					throw new Error(
						"A decision ID must end in # followed by a positive sequence.",
					);
				const id = args.id;
				return inHistory(args, api, context, (store, project) =>
					readDecision(store, id, offset(args.offset), project),
				);
			},
		}),
		defineTool({
			name: "memory_handoff",
			description:
				"Continue this submission in a fresh context. Write a note with the goal, settled decisions, evidence and next step. Memory adds a pointer to the context you leave.",
			parameters: obj({ note: str({ minLength: 1, maxLength: 4000 }) }),
			callers: ["model"],
			replay: "safe",
			async execute({ note }, api, context) {
				if (!note.trim() || note.length > 4000)
					throw new Error(
						"Note must contain text and hold at most 4,000 characters.",
					);
				const conversation = api.conversationId;
				const { entry, last } = await api.commit(async (tx) => {
					const head = await tx.latestHeadMarker(conversation);
					const entry =
						head?.head ??
						(
							await tx.scanEntries(
								{ conversationId: conversation, order: "ascending" },
								1,
							)
						).items[0]?.id;
					const last = await tx.latestEntryId(conversation);
					return { entry, last };
				}, context);
				const address = JSON.stringify({
					project: scope?.self,
					conversation,
					entry,
				});
				const pointer =
					entry === undefined
						? `Earlier context: memory_read(${address}).`
						: `Earlier context: entries ${entry} to ${last}. Start with memory_read(${address}).`;
				return {
					...output("Handing off."),
					control: { handoff: `${note}\n\n${pointer}` },
				};
			},
		}),
	];
	return defineExtension({ name: "memory", tools });
}

export const Memory = memoryExtension();
