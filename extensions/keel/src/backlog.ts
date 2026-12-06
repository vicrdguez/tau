import {
	type ConversationId,
	defineDoc,
	type EntryId,
	type Tx,
} from "tau/durable";
import { workRef } from "./shell.ts";
import {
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
		| { status: "open" | "parked" | "dropped" }
		| { status: "taken" | "done"; work: WorkId };
	notes: { by: WorkId; action: RouteAction; note: string }[];
};
const Backlog = defineDoc<{ items: Item[] }>({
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
	return { entry, row: items[item - 1]! };
}
export async function itemAt(tx: Tx, item: ItemId) {
	return (await tx.doc(Backlog)).items[item - 1];
}
export async function filing(tx: Tx, row: Item) {
	const entry = await tx.entry(ItemEntry, row.entry);
	if (!entry) throw Error(`Missing backlog entry ${row.entry}.`);
	return entry;
}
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
	const { conversationId: c, id, data } = entry;
	const { item, text, evidence } = data;
	const excerpt =
		preview === "sentence"
			? firstSentence(text)
			: preview && text.length > 400
				? text.slice(0, 400) + "…"
				: text;
	const pointer = agent
		? ` (entry ${id} in #${c}; filed at entry ${evidence} in #${c})`
		: "";
	const separator = preview === "sentence" ? ": " : "\n";
	return `Item ${item}, ${await filedBy(tx, data)}${pointer}${separator}${excerpt}`;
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
	const from = `From backlog item ${origin.item}, ${filer}${when}.`;
	if (origin.kind !== "split") return from;
	const split = row.notes.find((n) => n.action === "split")!;
	const router =
		split.by === data.from ? "that work" : await workRef(tx, split.by);
	const note = firstSentence(split.note);
	return `${from} Split into its own design by ${router}'s designer: ${note}`;
}
export async function browse(
	tx: Tx,
	{ query, before }: { query?: string; before?: ItemId },
) {
	const { items } = await tx.doc(Backlog);
	const match = query?.trim().toLowerCase();
	const rows: string[] = [];
	for (let i = Math.min(items.length, (before ?? Infinity) - 1); i > 0; i--) {
		const row = items[i - 1]!,
			{ routing } = row;
		if (routing.status === "done" || routing.status === "dropped") continue;
		const entry = await filing(tx, row);
		if (match && !entry.data.text.toLowerCase().includes(match)) continue;
		if (rows.length === 20) {
			rows.push(`Next page: before=${entry.data.item + 1}`);
			break;
		}
		rows.push(
			`${routing.status === "taken" ? `taken by ${await workRef(tx, routing.work)}` : routing.status} · ${await describeItem(tx, entry, { agent: true, preview: true })}`,
		);
	}
	return rows.join("\n\n") || "No matching backlog items.";
}
export async function handoverItems(tx: Tx, work: WorkId) {
	const lines: string[] = [];
	for (const row of (await tx.doc(Backlog)).items) {
		const entry = await filing(tx, row);
		const { routing, notes } = row;
		if (
			entry.data.from !== work &&
			!notes.some((n) => n.by === work) &&
			!("work" in routing && routing.work === work)
		)
			continue;
		const filer = await describeItem(tx, entry, { preview: "sentence" });
		const status =
			routing.status === "taken"
				? `taken by ${await workRef(tx, routing.work)}`
				: routing.status;
		lines.push(`- ${filer} · ${status}`);
	}
	return lines.length ? `## Filed during this work\n\n${lines.join("\n")}` : "";
}
export async function settleItems(
	tx: Tx,
	work: WorkId,
	status: "done" | "parked",
) {
	for (const row of (await tx.doc(Backlog)).items)
		if (row.routing.status === "taken" && row.routing.work === work)
			row.routing = status === "done" ? { status, work } : { status };
}
