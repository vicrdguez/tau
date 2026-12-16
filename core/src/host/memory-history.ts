import type {
	ConversationId,
	Cursor,
	EntryId,
	EntryRecord,
	Tx,
} from "@earendil-works/pi-durable";
import type { Decision, DecisionId } from "../store/index.js";

export const readers = {
	list: "memory_list",
	search: "memory_search",
	read: "memory_read",
	decision: "memory_decision",
} as const;
const readerNames = new Set<string>(Object.values(readers));
const SCAN = 64;
const BYTES = 8192;
const PROSE = 3072;
const ROWS = 6;

export type Direction = "newer" | "older";
type Scope = { project?: string | undefined };
type Place = Scope & { conversation: ConversationId; entry: EntryId };
type ReadStart = Scope & {
	conversation: ConversationId;
	entry: EntryId | undefined;
	offset: number | undefined;
	direction: Direction;
};
type Resume = Place & { offset: number; direction: Direction };
type Slice = {
	entry: EntryId;
	kind: string;
	offset: number;
	text: string;
	origin?: ConversationId;
	relatedConversation?: ConversationId;
};
type Hit = { from: Place & { offset: number }; kind: string; snippet: string };
type CatalogRow = {
	conversation: ConversationId;
	owner?: ConversationId;
	fork?: Place;
	preview?: string;
};

type Page<T> = { items: readonly T[]; next?: Cursor | undefined };
export type Answered = Extract<Decision, { status: "answered" }>;
export type History = Pick<
	Tx,
	"conversation" | "scanConversations" | "scanEntries"
> & {
	eventLog(): Promise<ConversationId>;
	answers(limit: number, cursor?: Cursor): Promise<Page<Answered>>;
	decision(id: DecisionId): Promise<{ record: Decision; basis: EntryRecord }>;
};

async function* scan<T>(page: (cursor?: Cursor) => Promise<Page<T>>) {
	let cursor: Cursor | undefined;
	do {
		const { items, next } = await page(cursor);
		yield* items;
		cursor = next;
	} while (cursor !== undefined);
}

function entries(history: History, query: Parameters<Tx["scanEntries"]>[0]) {
	return scan((cursor) => history.scanEntries(query, SCAN, cursor));
}

function conversations(history: History) {
	return scan((cursor) =>
		history.scanConversations({ order: "descending" }, SCAN, cursor),
	);
}

async function answersByBasis(history: History) {
	const answers = new Map<EntryId, Answered[]>();
	for await (const answer of scan((cursor) => history.answers(SCAN, cursor))) {
		const at = answers.get(answer.basis);
		if (at) {
			if (!at.some(({ id }) => id === answer.id)) at.push(answer);
		} else answers.set(answer.basis, [answer]);
	}
	return answers;
}

function fields(row: EntryRecord) {
	return row.data && typeof row.data === "object" && !Array.isArray(row.data)
		? row.data
		: undefined;
}

function body(row: EntryRecord) {
	const text = fields(row)?.text;
	return typeof text === "string" ? text : "";
}

function decisionText(record: Decision, basis: string, includeId = false) {
	const lines = includeId ? [`Decision ${record.id}`] : [];
	if (record.status === "answered") {
		lines.push(`Choice: ${record.choice}`);
		for (const [i, note] of record.annotations.entries()) {
			const target = note.range
				? JSON.stringify(basis.slice(note.range.start, note.range.end))
				: "whole basis";
			const attachments = note.attachments?.length;
			lines.push(
				`note ${i + 1} on ${target}: ${note.text}${attachments ? ` [${attachments} attachments]` : ""}`,
			);
			if (note.range)
				lines.push(`Basis range: ${note.range.start}:${note.range.end}`);
		}
		lines.push(`Answered at: ${new Date(record.at).toISOString()}`);
	}
	lines.push(`Title: ${record.title}`, `Choices: ${record.choices.join(", ")}`);
	return lines.join("\n");
}

function visible(content: string | readonly { type: string; text?: string }[]) {
	return typeof content === "string"
		? content
		: content
				.flatMap((part) => {
					if (part.type === "image") return ["[image]"];
					if (part.type === "text" && part.text !== undefined)
						return [part.text];
					return [];
				})
				.join("\n");
}

function render(row: EntryRecord, answers: readonly Answered[] = []) {
	const original = row.kind.startsWith("pi.") ? "" : body(row);
	const parts = original ? [original] : [];
	let firstUser: string | undefined;
	for (const msg of row.model ?? []) {
		switch (msg.role) {
			case "user": {
				const text = visible(msg.content);
				if (!text) break;
				if (row.kind === "pi.compaction" || row.kind === "pi.reset")
					parts.push(text);
				else {
					firstUser ??= text;
					parts.push(`User: ${text}`);
				}
				break;
			}
			case "assistant": {
				const text = msg.content
					.flatMap((part) => {
						if (part.type === "text") return [part.text];
						if (part.type === "toolCall") return [`Call ${part.name}`];
						return [];
					})
					.join("\n");
				if (text) parts.push(`Assistant: ${text}`);
				break;
			}
			case "system": {
				const text = [
					visible(msg.content),
					...Object.entries(msg.sections ?? {}).map(
						([name, value]) => `${name}: ${value ?? "[removed]"}`,
					),
				]
					.filter(Boolean)
					.join("\n");
				if (text) parts.push(`System: ${text}`);
				break;
			}
			case "toolResult": {
				if (readerNames.has(msg.toolName)) break;
				const text = visible(msg.content);
				parts.push(
					text ? `Tool ${msg.toolName}: ${text}` : `Tool ${msg.toolName}`,
				);
				break;
			}
		}
	}
	for (const answer of answers)
		parts.push(decisionText(answer, original, true));
	return { text: parts.join("\n\n"), firstUser };
}

function splitsPair(text: string, offset: number) {
	const left = text.charCodeAt(offset - 1);
	const right = text.charCodeAt(offset);
	return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

function clip(text: string, limit: number) {
	if (text.length <= limit) return text;
	const at = limit - 1;
	return `${text.slice(0, splitsPair(text, at) ? at - 1 : at)}…`;
}

function checkOffset(text: string, offset: number) {
	if (offset > text.length || splitsPair(text, offset))
		throw new Error(
			"Offset must be within the text and not split a surrogate pair.",
		);
}

function byteLength(value: object) {
	return Buffer.byteLength(JSON.stringify(value));
}

function fit(
	text: string,
	offset: number,
	direction: Direction,
	limit: number,
	accepts: (slice: string, boundary: number) => boolean,
) {
	const newer = direction === "newer";
	let high = Math.min(limit, newer ? text.length - offset : offset);
	let low = 0;
	const window = (length: number) => {
		let boundary = newer ? offset + length : offset - length;
		if (splitsPair(text, boundary)) boundary += newer ? -1 : 1;
		return {
			slice: newer
				? text.slice(offset, boundary)
				: text.slice(boundary, offset),
			boundary,
		};
	};
	const full = window(high);
	if (accepts(full.slice, full.boundary)) return full;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		const { slice, boundary } = window(mid);
		if (accepts(slice, boundary)) low = mid;
		else high = mid - 1;
	}
	return window(low);
}

async function requireConversation(history: History, id: ConversationId) {
	if (!(await history.conversation(id)))
		throw new Error("Conversation not found.");
}

export async function list(
	history: History,
	current: ConversationId | undefined,
	before?: ConversationId,
	project?: string,
) {
	const rows: CatalogRow[] = [];
	const eventLog = await history.eventLog();
	let nextBefore: ConversationId | null = null;
	for await (const record of conversations(history)) {
		if (before !== undefined && record.id >= before) continue;
		if (rows.length === 10) {
			nextBefore = rows.at(-1)?.conversation ?? null;
			break;
		}
		const row: CatalogRow = { conversation: record.id };
		if (record.owner) row.owner = record.owner.conversationId;
		if (record.parent)
			row.fork = {
				project,
				conversation: record.parent.conversationId,
				entry: record.parent.at,
			};
		const opening = await history.scanEntries(
			{ conversationId: record.id, order: "ascending" },
			SCAN,
		);
		for (const entry of opening.items) {
			const { firstUser } = render(entry);
			if (!firstUser) continue;
			row.preview = clip(firstUser, 96);
			break;
		}
		rows.push(row);
	}
	const result = { current, eventLog, rows };
	return project === undefined
		? { ...result, nextBefore }
		: {
				project,
				...result,
				next: nextBefore === null ? null : { project, before: nextBefore },
			};
}

function parseQuery(query: string) {
	if (query.length > 200)
		throw new Error("Query must hold at most 200 characters.");
	const terms = Array.from(
		query.matchAll(/"([^"]*)"|[^\s"]+|"/gu),
		([token, phrase]) => {
			if (token === '"') throw new Error("Close the quoted phrase.");
			if (phrase !== undefined && !phrase.trim())
				throw new Error("Quoted phrases must contain text.");
			return new RegExp(
				(phrase ?? token).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
				"giu",
			);
		},
	);
	if (terms.length < 1 || terms.length > 8)
		throw new Error("Query must hold 1 to 8 terms.");
	return terms;
}

function matchOffset(text: string, terms: readonly RegExp[]) {
	let rarest = Infinity;
	let offset: number | undefined;
	for (const term of terms) {
		term.lastIndex = 0;
		const first = term.exec(text);
		if (!first) return undefined;
		let count = 1;
		while (count < rarest && term.exec(text)) count++;
		if (count < rarest) {
			offset = first.index;
			rarest = count;
		}
	}
	return offset;
}

export async function search(
	history: History,
	{
		query,
		conversation,
		before,
		project,
	}: Scope & {
		query: string;
		conversation: ConversationId | undefined;
		before: EntryId | undefined;
	},
) {
	const terms = parseQuery(query);
	const resume = (before: number) => ({ project, query, conversation, before });
	// The full query is part of the scoped continuation and may grow when JSON-escaped.
	const envelopeBytes =
		project === undefined
			? 0
			: byteLength({
					project,
					hits: [],
					next: resume(Number.MAX_SAFE_INTEGER),
				});
	const hitBudget = Math.min(
		1300,
		Math.floor((BYTES - envelopeBytes - (ROWS - 1)) / ROWS),
	);
	if (conversation !== undefined)
		await requireConversation(history, conversation);
	const answers = await answersByBasis(history);
	const hits: Hit[] = [];
	const scopes =
		conversation !== undefined
			? [{ id: conversation }]
			: conversations(history);
	for await (const { id } of scopes) {
		for await (const row of entries(history, {
			conversationId: id,
			order: "descending",
			...(before === undefined ? {} : { maxEntryId: (before - 1) as EntryId }),
		})) {
			const oldestKept = hits[ROWS];
			if (oldestKept && row.id <= oldestKept.from.entry) break;
			if (conversation === undefined && row.conversationId !== id) continue;
			const { text } = render(row, answers.get(row.id));
			const offset = matchOffset(text, terms);
			if (offset === undefined) continue;
			const hit: Hit = {
				from: { project, conversation: id, entry: row.id, offset },
				kind: clip(row.kind, 64),
				snippet: "",
			};
			let start = Math.max(0, offset - 48);
			if (splitsPair(text, start)) start++;
			hit.snippet = fit(
				text,
				start,
				"newer",
				192,
				(snippet) => byteLength({ ...hit, snippet }) <= hitBudget,
			).slice;
			hits.push(hit);
			hits.sort((a, b) => b.from.entry - a.from.entry);
			if (hits.length > ROWS + 1) hits.pop();
		}
	}
	const more = hits.length > ROWS;
	if (more) hits.pop();
	const nextBefore = more ? (hits.at(-1)?.from.entry ?? null) : null;
	return project === undefined
		? { hits, nextBefore }
		: { project, hits, next: nextBefore === null ? null : resume(nextBefore) };
}

export async function read(history: History, start: ReadStart) {
	const { project, conversation, direction, entry, offset } = start;
	const header = project === undefined ? {} : { project, conversation };
	await requireConversation(history, conversation);
	const answers = await answersByBasis(history);
	const eventLog = await history.eventLog();
	const newer = direction === "newer";
	const scanFrom = entries(history, {
		conversationId: conversation,
		order: newer ? "ascending" : "descending",
		...(entry === undefined
			? {}
			: newer
				? { minEntryId: entry }
				: { maxEntryId: entry }),
	});
	const rows: Slice[] = [];
	let next: Resume | null = null;
	let first = true;
	let left = PROSE;
	const roomForNext = {
		project,
		conversation,
		entry: Number.MAX_SAFE_INTEGER,
		offset: Number.MAX_SAFE_INTEGER,
		direction,
	};
	for await (const row of scanFrom) {
		if (first && entry !== undefined && row.id !== entry)
			throw new Error("Entry is not visible in this conversation.");
		const { text } = render(row, answers.get(row.id));
		const from = (first ? offset : undefined) ?? (newer ? 0 : text.length);
		first = false;
		checkOffset(text, from);
		if (newer ? from === text.length : from === 0) continue;
		const makeNext = (boundary: number) => ({
			project,
			conversation,
			entry: row.id,
			offset: boundary,
			direction,
		});
		if (left === 0 || rows.length === ROWS) {
			next = makeNext(from);
			break;
		}
		const related =
			conversation === eventLog ? fields(row)?.conversation : undefined;
		const slice: Slice = {
			entry: row.id,
			kind: clip(row.kind, 64),
			offset: from,
			text: "",
			...(row.conversationId !== conversation
				? { origin: row.conversationId }
				: {}),
			...(typeof related === "number" &&
			Number.isSafeInteger(related) &&
			related > 0
				? { relatedConversation: related as ConversationId }
				: {}),
		};
		const { slice: fitted, boundary } = fit(
			text,
			from,
			direction,
			left,
			(text, at) =>
				byteLength({
					...header,
					rows: [...rows, { ...slice, offset: newer ? from : at, text }],
					next: roomForNext,
				}) <= BYTES,
		);
		if (fitted)
			rows.push({ ...slice, offset: newer ? from : boundary, text: fitted });
		left -= fitted.length;
		if (newer ? boundary < text.length : boundary > 0) {
			next = makeNext(boundary);
			break;
		}
	}
	if (first && entry !== undefined)
		throw new Error("Entry is not visible in this conversation.");
	if (!newer) rows.reverse();
	return { ...header, rows, next };
}

export async function readDecision(
	history: History,
	id: DecisionId,
	offset = 0,
	project?: string,
) {
	const { record, basis } = await history.decision(id);
	const header = {
		...(project === undefined ? {} : { project, id }),
		status: record.status,
		conversation: record.conversation,
		basis: { project, conversation: basis.conversationId, entry: basis.id },
	};
	const resume = (offset: number) => ({ project, id, offset });
	const rendered = decisionText(record, body(basis));
	checkOffset(rendered, offset);
	const { slice: text, boundary } = fit(
		rendered,
		offset,
		"newer",
		PROSE,
		(text, at) => byteLength({ ...header, text, next: resume(at) }) <= BYTES,
	);
	return {
		...header,
		text,
		next: boundary === rendered.length ? null : resume(boundary),
	};
}
