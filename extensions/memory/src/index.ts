import { type DecisionId, decision, eventLog } from "tau";
import {
	type ConversationId,
	defineExtension,
	defineTool,
	type EntryId,
	type Extension,
	type ToolExecutionApi,
} from "tau/durable";
import { int, obj, oneOf, opt, str } from "tau/schema";
import {
	type Answered,
	type History,
	list,
	parseQuery,
	read,
	readDecision,
	readers,
	search,
} from "./history.ts";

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

function history(api: ToolExecutionApi, context: Context): History {
	return {
		conversation: (id) => api.commit((tx) => tx.conversation(id), context),
		scanConversations: (...args) =>
			api.commit((tx) => tx.scanConversations(...args), context),
		scanEntries: (...args) =>
			api.commit((tx) => tx.scanEntries(...args), context),
		eventLog: () => api.commit(eventLog, context),
		answers: (limit, cursor) =>
			api.commit(async (tx) => {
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
			}, context),
		decision: (id) =>
			api.commit(async (tx) => {
				const record = await decision(tx, id);
				if (!record) throw new Error("Decision not found.");
				const basis = await tx.entry(record.basis);
				if (!basis) throw new Error("Decision basis not found.");
				return { record, basis };
			}, context),
	};
}

function output(text: string) {
	return { output: [{ type: "text" as const, text }] };
}

function page(value: object) {
	return output(JSON.stringify(value));
}

export const extension: Extension = defineExtension({
	name: "memory",
	tools: [
		defineTool({
			name: readers.list,
			description:
				"List project conversations newest first, with owner, fork point, opening words, current conversation and event log. Pass nextBefore as before for more.",
			parameters: obj({ before: opt(id) }),
			replay: "safe",
			async execute({ before }, api, context) {
				return page(
					await list(
						history(api, context),
						api.conversationId,
						before === undefined
							? undefined
							: (positive(before) as ConversationId),
					),
				);
			},
		}),
		defineTool({
			name: readers.search,
			description:
				'Search readable project history, including owner answers and entries before resets. All words and "quoted phrases" must match. Pass a hit\'s from directly to memory_read; pass nextBefore as before for older hits.',
			parameters: obj({
				query: str({ maxLength: 200 }),
				conversation: opt(id),
				before: opt(id),
			}),
			replay: "safe",
			async execute({ query, conversation, before }, api, context) {
				return page(
					await search(
						history(api, context),
						parseQuery(query),
						conversation === undefined
							? undefined
							: (positive(conversation) as ConversationId),
						before === undefined ? undefined : (positive(before) as EntryId),
					),
				);
			},
		}),
		defineTool({
			name: readers.read,
			description:
				"Read project history from a conversation, optional entry and UTF-16 offset. Direction defaults to newer. With no entry, start at that direction's end of the conversation. Pass next unchanged to continue.",
			parameters: obj({
				conversation: id,
				entry: opt(id),
				offset: opt(position),
				direction: opt(oneOf(["newer", "older"])),
			}),
			replay: "safe",
			async execute(args, api, context) {
				if (args.entry === undefined && args.offset !== undefined)
					throw new Error("Offset requires entry.");
				return page(
					await read(history(api, context), {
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
				"Look up a decision by exact ID. Returns its status, actual basis address and recorded choice and notes if answered. Pass next unchanged for more text.",
			parameters: obj({ id: str({ maxLength: 512 }), offset: opt(position) }),
			replay: "safe",
			async execute(args, api, context) {
				if (args.id.length > 512 || !decisionId(args.id))
					throw new Error(
						"A decision ID must end in # followed by a positive sequence.",
					);
				return page(
					await readDecision(
						history(api, context),
						args.id,
						offset(args.offset),
					),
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
				const address = JSON.stringify({ conversation, entry });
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
	],
});
