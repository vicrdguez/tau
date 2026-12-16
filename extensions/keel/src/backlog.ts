import type { DecisionId, WorkflowView } from "tau";
import {
	type ConversationId,
	defineDoc,
	type EntryId,
	type Tx,
} from "tau/durable";
import { savedDesignText, workRef, workTitle } from "./shell.ts";
import {
	type Desk,
	type Filer,
	ItemEntry,
	type ItemId,
	type Origin,
	type RouteAction,
	type WorkId,
} from "./work.ts";

type Item = {
	entry: EntryId;
	routing:
		| { status: "open"; desk?: Desk }
		| { status: "parked" | "dropped" }
		| { status: "taken" | "done"; work: WorkId };
	notes: { by: WorkId; action: RouteAction; note: string }[];
};
type SavedDesign = { kind: "saved_design"; work: WorkId; decision: DecisionId };
const Backlog = defineDoc<{ items: (Item | SavedDesign)[] }>({
	kind: "keel.backlog",
	version: 1,
	scope: "session",
	initial: () => ({ items: [] }),
	checkpointWhen: () => true,
});
export async function fileItem(
	tx: Tx,
	conversation: ConversationId,
	from: WorkId,
	role: Filer,
	evidence: EntryId,
	text: string,
) {
	const { items } = await tx.doc(Backlog);
	const item = items.length + 1;
	const entry = await tx.appendEntry(ItemEntry, conversation, {
		data: { item, from, role, evidence, text },
	});
	items.push({ entry: entry.id, routing: { status: "open" }, notes: [] });
	return { entry, row: items[item - 1] as Item };
}
export async function saveDesign(tx: Tx, work: WorkId, decision: DecisionId) {
	return (await tx.doc(Backlog)).items.push({
		kind: "saved_design",
		work,
		decision,
	});
}
async function rowAt(tx: Tx, item: ItemId) {
	return (await tx.doc(Backlog)).items[item - 1];
}
export async function itemAt(tx: Tx, item: ItemId) {
	const row = await rowAt(tx, item);
	return row && !("kind" in row) ? row : undefined;
}
export async function savedDesignAt(tx: Tx, item: ItemId) {
	const row = await rowAt(tx, item);
	return row && "kind" in row ? row : undefined;
}
export async function filing(tx: Tx, row: Item) {
	const entry = await tx.entry(ItemEntry, row.entry);
	if (!entry) throw Error(`Missing backlog entry ${row.entry}.`);
	return entry;
}
export const itemKey = (item: ItemId, row: Item) => `${item}:${row.entry}`;
export function itemNumber(key: string) {
	const prefix = key.split(":", 1)[0];
	const item = Number(prefix);
	return Number.isSafeInteger(item) && item > 0 && String(item) === prefix
		? item
		: undefined;
}
const active = ({ routing }: Item) =>
	routing.status !== "done" && routing.status !== "dropped";
const startKey = (item: ItemId, row: Item) =>
	row.routing.status === "parked" ? itemKey(item, row) : undefined;
const previewText = (text: string) =>
	text.length > 400 ? `${text.slice(0, 400)}…` : text;
async function filedBy(tx: Tx, { from, role }: { from: WorkId; role: Filer }) {
	return `filed by the ${role} of ${await workRef(tx, from)}`;
}
export async function describeItem(
	tx: Tx,
	entry: Awaited<ReturnType<typeof filing>>,
	{
		agent = false,
		preview = false,
	}: { agent?: boolean; preview?: boolean | "sentence" } = {},
) {
	const { data } = entry;
	const { item, text } = data;
	const excerpt =
		preview === "sentence"
			? firstSentence(text)
			: preview
				? previewText(text)
				: text;
	const pointer = agent ? evidenceAddress(entry) : "";
	const separator = preview === "sentence" ? ": " : "\n";
	return `Item ${item}, ${await filedBy(tx, data)}${pointer}${separator}${excerpt}`;
}
function evidenceAddress({
	id,
	conversationId,
	data,
}: Awaited<ReturnType<typeof filing>>) {
	return ` (entry ${id} in #${conversationId}; filed at entry ${data.evidence} in #${conversationId})`;
}
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
const firstSentence = (text: string) =>
	sentences
		.segment(text.replace(/\s+/g, " ").trim())
		[Symbol.iterator]()
		.next()
		.value?.segment.trim() ?? "";
export async function originText(tx: Tx, origin: Origin | undefined) {
	if (!origin) return "";
	const row = (await itemAt(tx, origin.item))!;
	const { data } = await filing(tx, row);
	const filer = await filedBy(tx, data);
	if (origin.kind === "parked")
		return `Started from parked item ${origin.item} at the owner's request, ${filer}.`;
	const when = ["coordinator", "worker", "verifier"].includes(data.role)
		? " while building it"
		: "";
	return `From backlog item ${origin.item}, ${filer}${when}.`;
}
export async function browse(
	tx: Tx,
	{ query, before }: { query?: string; before?: ItemId },
	references: boolean,
) {
	const { items } = await tx.doc(Backlog);
	const match = query?.trim().toLowerCase();
	const rows: { text: string; startKey?: string }[] = [];
	for (let i = Math.min(items.length, (before ?? Infinity) - 1); i > 0; i--) {
		const row = items[i - 1]!;
		let text: string;
		let start: string | undefined;
		if ("kind" in row) {
			const document = await savedDesignText(tx, row.work, row.decision);
			if (document === undefined) continue;
			const name = await workTitle(tx, row.work);
			if (
				match &&
				!name.toLowerCase().includes(match) &&
				!document.toLowerCase().includes(match)
			)
				continue;
			text = `Item ${i} · Saved design · ${name} (#${row.work})\n${previewText(document)}`;
		} else {
			if (!active(row)) continue;
			const entry = await filing(tx, row);
			if (match && !entry.data.text.toLowerCase().includes(match)) continue;
			const { routing } = row;
			text = `${routing.status === "taken" ? `taken by ${await workRef(tx, routing.work)}` : routing.status} · ${await describeItem(tx, entry, { agent: true, preview: true })}`;
			if (references) start = startKey(i, row);
		}
		if (rows.length === 20) {
			rows.push({ text: `Next page: before=${i + 1}` });
			break;
		}
		rows.push({ text, ...(start !== undefined && { startKey: start }) });
	}
	return rows;
}

const routingText = ({ routing }: Item) =>
	"work" in routing ? `${routing.status} by #${routing.work}` : routing.status;
const viewHeading = (
	row: Item,
	{ item, role, from }: Awaited<ReturnType<typeof filing>>["data"],
) => `${routingText(row)} · Item ${item}, filed by the ${role} of #${from}`;

export const workflowView: WorkflowView = {
	description:
		"Keel backlog: live open, parked and taken findings. Look up full filings and evidence by item number. Only parked findings can start a new design.",
	async page(reader, { limit, cursor }, context) {
		const { items = [] } = (await reader.snapshot(Backlog, context)) ?? {};
		const before = cursor === undefined ? items.length + 1 : itemNumber(cursor);
		if (
			before === undefined ||
			(cursor !== undefined && cursor !== String(before))
		)
			throw new Error("Invalid backlog cursor.");
		const page: Awaited<ReturnType<WorkflowView["page"]>>["items"][number][] =
			[];
		for (let i = Math.min(items.length, before - 1); i > 0; i--) {
			const row = items[i - 1]!;
			if ("kind" in row || !active(row)) continue;
			if (page.length === limit) return { items: page, next: String(i + 1) };
			const entry = await reader.entry(ItemEntry, row.entry, context);
			if (!entry || entry.data.item !== i) continue;
			const start = startKey(i, row);
			page.push({
				key: itemKey(i, row),
				summary: `${viewHeading(row, entry.data)}\n${previewText(entry.data.text)}`,
				...(start !== undefined && { startKey: start }),
			});
		}
		return { items: page };
	},
	async detail(reader, key, context) {
		const item = itemNumber(key);
		if (item === undefined) return;
		const row = (await reader.snapshot(Backlog, context))?.items[item - 1];
		if (
			!row ||
			"kind" in row ||
			(key !== String(item) && key !== itemKey(item, row))
		)
			return;
		const entry = await reader.entry(ItemEntry, row.entry, context);
		if (!entry || entry.data.item !== item) return;
		const start = startKey(item, row);
		return {
			text: `${viewHeading(row, entry.data)}${evidenceAddress(entry)}\n${entry.data.text}`,
			...(start !== undefined && { startKey: start }),
		};
	},
};

export async function handoverItems(tx: Tx, work: WorkId) {
	const findings: {
		entry: Awaited<ReturnType<typeof filing>>;
		routing: Item["routing"];
	}[] = [];
	for (const row of (await tx.doc(Backlog)).items) {
		if ("kind" in row) continue;
		const entry = await filing(tx, row);
		const { routing, notes } = row;
		if (
			entry.data.from !== work &&
			!notes.some((n) => n.by === work) &&
			!("work" in routing && routing.work === work)
		)
			continue;
		findings.push({ entry, routing });
	}
	if (!findings.length) return "";
	const lines: string[] = [];
	const summary = findings.length > 8;
	if (summary) {
		const parked = findings.filter((f) => f.routing.status === "parked").length;
		const dropped = findings.filter(
			(f) => f.routing.status === "dropped",
		).length;
		lines.push(
			`${findings.length} findings. ${findings.length - parked - dropped} taken, ${dropped} dropped, ${parked} parked.`,
		);
	}
	for (const { entry, routing } of findings) {
		if (summary && routing.status !== "parked") continue;
		const filer = await describeItem(tx, entry, { preview: "sentence" });
		const status =
			routing.status === "taken"
				? `taken by ${await workRef(tx, routing.work)}`
				: routing.status;
		lines.push(`- ${filer} · ${status}`);
	}
	return `## Filed during this work\n\n${lines.join("\n")}`;
}
export async function settleItems(
	tx: Tx,
	work: WorkId,
	status?: "done" | "parked",
) {
	for (const row of (await tx.doc(Backlog)).items) {
		if ("kind" in row) continue;
		if (
			row.routing.status === "open" &&
			(await filing(tx, row)).data.from === work
		)
			row.routing = { status: "parked" };
		else if (
			status &&
			row.routing.status === "taken" &&
			row.routing.work === work
		)
			row.routing = status === "done" ? { status, work } : { status };
	}
}
